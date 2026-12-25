"""Synthetic HTTP discovery fixtures. No DNS resolution or external calls."""
import asyncio
import gzip
import json
import sys

import httpx
import pytest

from agentgate_connect import Doctor, __main__ as cli
from agentgate_connect._protocol import MODERN, DoctorReport
from agentgate_connect._site import Document, inspect_site
from agentgate_connect._transport import Http, Page, absolute, origin

BASE = "https://shop.invalid"
CARD = "application/mcp-server-card+json"
CATALOG = "application/ai-catalog+json"


class Blocks(httpx.AsyncByteStream):
    def __init__(self, data):
        self.data = data

    async def __aiter__(self):
        for i in range(0, len(self.data), 15):
            yield self.data[i:i + 15]


def html(body, mime="text/html", compressed=False):
    raw = body if isinstance(body, bytes) else body.encode()
    headers = {"content-type": mime}
    if compressed:
        headers["content-encoding"] = "gzip"
        raw = gzip.compress(raw)
    return httpx.Response(200, headers=headers, stream=Blocks(raw))


def redirect(target):
    return httpx.Response(307, headers={"location": target})


def data(media, obj):
    return httpx.Response(200, json=obj, headers={"content-type": media})


def inspect(pages, *, root="/shop/", endpoint="/shop/mcp", registry=False):
    requests = []

    class Client(Http):
        async def fetch(self, url, *args, **kwargs):
            if kwargs.get("registry"):
                assert kwargs["anonymous"]
                raise OSError("fixture: registry offline")
            return await super().fetch(url, *args, **kwargs)

    async def respond(request):
        assert request.url.host == "shop.invalid" and not request.url.fragment
        assert request.headers["user-agent"]
        target = request.url.raw_path.decode()
        requests.append((request.method, target))
        if target in pages:
            return pages[target]()
        if target != endpoint:
            return httpx.Response(404)
        if request.method == "GET":
            return httpx.Response(405)
        msg = json.loads(request.content)
        assert msg["method"] in ("server/discover", "tools/list")
        result = ({"supportedVersions": [MODERN], "capabilities": {"tools": {}}}
                  if msg["method"] == "server/discover" else {"tools": [], "ttlMs": 0, "cacheScope": "private"})
        return data("application/json", {"jsonrpc": "2.0", "id": msg["id"], "result": result})

    async def run():
        options = Doctor(disable=("guides", "a2a"), registry="example.test/fixture" if registry else None)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            channel = Client(client, BASE + root, 1, {})
            channel.max_redirects = 3
            report = DoctorReport("http")
            await inspect_site(report, channel, options)
            return report

    report = asyncio.run(run())
    checks = {check.id: check.status for check in report.checks}
    return report, requests, checks


def test_resolve_against_final_page_catalog_and_card_urls():
    pages = {
        "/shop": lambda: redirect("/en/?lang=en#about"),
        "/en/?lang=en": lambda: html(
            b'<link rel=ai-catalog href="./catalog"><a href="/docs/mcp">Docs</a>'
            b'<a href="https://away.invalid/llms.txt">Elsewhere</a><a href="llms.txt#top">Caf\xe9</a>',
            "text/html; charset=ISO-8859-1", True),
        "/en/llms.txt": lambda: html("# Instructions", "text/markdown"),
        "/en/catalog": lambda: redirect("../inventory/current.json?v=1"),
        "/inventory/current.json?v=1": lambda: data(CATALOG, {"entries": [
            {"url": "menu.md?v=2#top", "type": "text/markdown"}, {"url": "card.json", "type": CARD}]}),
        "/inventory/menu.md?v=2": lambda: html("# Tea", "text/markdown"),
        "/inventory/card.json": lambda: redirect("./cards/latest"),
        "/inventory/cards/latest": lambda: data(CARD, {"remotes": [
            {"type": "streamable-http", "url": "../rpc?locale=fr#setup"}]}),
        "/inventory/rpc?locale=fr": lambda: redirect("./rpc/?locale=fr"),
    }
    report, seen, checks = inspect(pages, root="/shop", endpoint="/inventory/rpc/?locale=fr")
    assert report.ok and checks["mcp.handshake"] == checks["mcp.connection-card"] == "pass"
    assert ("GET", "/en/llms.txt") in seen and ("GET", "/inventory/menu.md?v=2") in seen
    assert seen.count(("POST", "/inventory/rpc/?locale=fr")) == 2
    assert all(target not in ("/mcp", "/docs/mcp") for _, target in seen)
    assert "locale=" not in json.dumps(report.to_dict()) and "lang=" not in report.format()


@pytest.mark.parametrize("body,endpoint", [
    ('<a href="/docs/mcp">Docs</a><link rel=mcp href="api?x=y#connect">', "/shop/api?x=y"),
    ('<a href="/docs/mcp">Docs</a><a href="/mcp">Use</a>', "/mcp"),
    ('<a href="/docs/mcp">Docs</a><a href="mcp">Use</a>', "/shop/mcp"),
    ('<a href="/api/mcp">Use</a>', "/api/mcp"),
    ('<a href="https://other.invalid/mcp">Other</a><link rel=mcp href="./rpc">', "/shop/rpc"),
    ('<a href="https://other.invalid/mcp">Other</a><a href="/mcp">Use</a>', "/mcp"),
    ("No link", "/shop/mcp"),
    ("No link", "/mcp"),
])
def test_select_the_local_mcp_address(body, endpoint):
    report, seen, checks = inspect({"/shop/": lambda: html(body)}, endpoint=endpoint)
    assert report.ok and checks["mcp.handshake"] == "pass"
    assert seen.count(("POST", endpoint)) == 2
    assert ("GET", "/docs/mcp") not in seen


def test_other_sites_cannot_mask_a_failing_own_endpoint():
    markup = '<a href="https://other.invalid/mcp">Other</a><a href="/mcp">Local</a>'
    report, seen, checks = inspect({"/shop/": lambda: html(markup), "/mcp": lambda: httpx.Response(500)})
    assert not report.ok and checks["mcp.handshake"] == "fail" and ("POST", "/mcp") in seen
    report, _, checks = inspect({"/shop/": lambda: html('<a href="https://other.invalid/mcp">Other</a>')})
    assert checks["mcp.handshake"] == "skip" and report.assessments["connection"]["outcome"] == "off-origin"


@pytest.mark.parametrize("wrapper", ["noscript", "nav hidden", "div style='display:none'", "div inert"])
def test_hidden_markup_links_are_distinct_from_visible_text(wrapper):
    body = (f'<template><a href="/mcp">Inert</a></template><{wrapper}>'
            f'<a href="/actual/mcp">Hidden</a></{wrapper.split()[0]}>Welcome')
    report, seen, checks = inspect({"/shop/": lambda: html(body)}, endpoint="/actual/mcp")
    assert checks["mcp.handshake"] == "pass" and ("GET", "/mcp") not in seen
    assert report.assessments["textOnly"]["html"] == "none"


def test_json_ld_accepts_media_parameters_and_ignores_template_links():
    body = ('<script type="application/ld+json; charset=utf-8">{"@type":"Product","name":"Coffee"}</script>'
            '<nav hidden><template><link rel=mcp href="/inert"></template></nav>'
            '<style><a href="/mcp">style</a></style><script><a href="/mcp">script</a></script>')
    page = Document(Page(200, body, httpx.Headers(), BASE))
    assert [p["name"] for p in page.products] == ["Coffee"]
    assert not page.links


def test_catalog_limit_warns_without_probing_entry_65():
    entries = [{"type": "text/plain", "url": "info.txt"}] * 64 + [{"type": CARD, "url": "/extra.json"}]
    pages = {"/shop/": lambda: html("Welcome"),
             "/.well-known/ai-catalog.json": lambda: data(CATALOG, {"entries": entries}),
             "/.well-known/info.txt": lambda: html("ok", "text/plain")}
    report, seen, checks = inspect(pages)
    assert report.ok and checks["catalog.limit"] == "warn"
    assert ("GET", "/extra.json") not in seen and seen.count(("GET", "/.well-known/info.txt")) == 1


def test_invalid_link_port_is_isolated_to_the_advertised_surface():
    report, _, checks = inspect({"/shop/": lambda: html('<a href="http://localhost:PORT/llms.txt">Broken</a>')})
    assert not report.ok and not report.incomplete
    assert checks["fetch.llms-txt"] == "fail" and checks["mcp.handshake"] == "pass"
    report, _, checks = inspect({"/shop/": lambda: html('<link rel=mcp href="https://shop.invalid:BAD/mcp">')})
    assert not report.incomplete and checks["mcp.handshake"] == "fail"


def test_registry_outage_does_not_discard_results():
    report, _, checks = inspect({"/shop/": lambda: html('<a href="mcp">Use</a>')}, registry=True)
    assert report.exit_code == 1
    assert checks["registry.mcp"] == "fail" and checks["mcp.handshake"] == "pass"
    assert report.assessments["connection"]["status"] == "pass"


@pytest.mark.parametrize("url", ["https://shop.invalid:abc", "https://shop.invalid:0", BASE + "/?lang=en",
                                 BASE + "/#section", BASE + "/?", BASE + "/#"])
def test_bad_root_is_usage_error_without_a_traceback(url, monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["agentgate-doctor-py", url])
    with pytest.raises(SystemExit) as error:
        cli.main()
    assert error.value.code == 2
    assert "Traceback" not in capsys.readouterr().err


def test_reference_fragments_and_queries_never_change_the_origin():
    address = absolute(BASE + "/shop/", "mcp?language=fr#details")
    assert address == BASE + "/shop/mcp?language=fr"
    assert origin(address) == BASE + "/"
    for ref in ("https://user@shop.invalid/path", "http://@shop.invalid/path", "javascript:alert", "https://bad:abc/"):
        with pytest.raises(ValueError):
            absolute(BASE, ref)


@pytest.mark.parametrize("media,body,compressed,text", [
    ('text/html; charset="iso-8859-1"', b"Caf\xe9", False, "Café"),
    ("text/html; charset=utf-8", b"Caf\xe9", False, "Caf�"),
    ("text/html; charset=unknown", b"Caf\xe9", False, "Caf�"),
    ("text/html", "Café".encode(), True, "Café"),
    ("text/html", b"a" * 1025, True, None),
    ("application/json", b'{"bad":"\xe9"}', True, None),
])
def test_html_fallback_and_gzip_limits_keep_json_strict(media, body, compressed, text):
    async def run():
        transport = httpx.MockTransport(lambda _: html(body, media, compressed))
        async with httpx.AsyncClient(transport=transport) as client:
            channel = Http(client, BASE, 1, {})
            channel.max_bytes = 1024
            if text is None:
                with pytest.raises(ValueError):
                    await channel.fetch(BASE)
            else:
                assert (await channel.fetch(BASE)).body == text

    asyncio.run(run())

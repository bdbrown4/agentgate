"""Synthetic transports only. No remote hosts or external identity providers."""
import asyncio
import threading

import httpx
import pytest
from starlette.datastructures import Headers
from starlette.requests import Request
from starlette.responses import Response

from agentgate_connect import AgentGateway, ConfigurationError, RateLimiter, mcp_server_card_url
from agentgate_connect import _http_pool, _public
from agentgate_connect._federation_http import _parse
from agentgate_connect._protocol import strict_json
from agentgate_connect.links import agent_discovery_headers, markdown_headers
from agentgate_connect.state import MemoryStore
from agentgate_connect.traffic import public_document_handler

URL = "https://fixture.example"


def app(**kwargs):
    return AgentGateway(name="Local", url=URL, **kwargs)


def request(path, *, method="GET", headers=None, receive=None):
    return Request(dict(type="http", scheme="https", path=path, method=method, query_string=b"",
                        client=("192.0.2.1", 3000), server=("fixture.example", 443),
                        headers=Headers({"host": "fixture.example", **(headers or {})}).raw),
                   receive=receive)


def test_quota_charges_batches_up_front_and_across_workers():
    async def run(store):
        calls = []
        workers = [app(rate_limit=RateLimiter(max_requests=3, store=store)) for _ in range(2)]
        for gateway in workers:
            @gateway.tool("ping", public=True)
            async def ping(args, ctx):
                calls.append(True)
                return {"content": []}

        async def send(worker):
            payload = [dict(jsonrpc="2.0", method="tools/call", id=i,
                            params={"name": "ping", "arguments": {}}) for i in range(2)]
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=worker), base_url=URL) as client:
                return await client.post("/mcp", json=payload)

        first, second = await asyncio.gather(send(workers[0]), send(workers[1 if store else 0]))
        assert sorted((first.status_code, second.status_code)) == [200, 429]
        assert sorted((first.headers["x-ratelimit-remaining"], second.headers["x-ratelimit-remaining"])) == ["0", "1"]
        assert len(calls) == 2
    asyncio.run(run(None))
    asyncio.run(run(MemoryStore()))


def test_request_clock_is_for_the_body_only_and_health_does_not_consume_quota():
    class Stalled(MemoryStore):
        calls = 0

        async def incr(self, *args):
            self.calls += 1
            await asyncio.Event().wait()

    async def run():
        store = Stalled()
        gateway = app(request_body_timeout=.02, rate_limit=RateLimiter(1, store=store))

        @gateway.route("PATCH", "/widget/*")
        async def update(req):
            await asyncio.sleep(.05)
            return Response(status_code=204)

        async def hang():
            await asyncio.Event().wait()

        async def done():
            return {"type": "http.request", "body": b"{}"}

        assert gateway.matches_path("/widget/id")
        assert (await gateway.handle(request("/health"))).status_code == 200
        assert (await gateway.handle(request("/widget/id", method="PATCH", receive=hang))).status_code == 408
        assert store.calls == 0
        assert (await gateway.handle(request("/widget/id", method="PATCH", receive=done))).status_code == 204
        assert (await gateway.handle(request("/widget/id", method="PATCH", receive=done))).status_code == 429
        assert (await gateway.handle(request("/health"))).status_code == 200
        assert store.calls == 2
    asyncio.run(asyncio.wait_for(run(), timeout=4))


def test_public_documents_use_the_last_trusted_hop_without_disclosing_headers():
    async def run():
        gateway = app(rate_limit=RateLimiter(1, trust_proxy=True))
        get = public_document_handler(gateway, documents=["llms"], origins=[])

        async def read(address):
            res = await get(request("/llms.txt", headers={"x-forwarded-for": "192.0.2.17, " + address}))
            return res.status_code

        assert await read("192.0.2.8:50001") == 200
        assert await read("[::ffff:192.0.2.8]:50002") == 429
        assert await read("[2001:db8::8]:50002") == 200
        assert await read("2001:db8:0::8") == 429
        assert await read("192.0.2.9") == 200
    asyncio.run(run())


def test_cached_responses_retain_both_vary_and_link_fields_without_sharing_cors():
    async def run():
        origins = ["https://a.example", "https://b.example"]
        gateway = app(origins=origins)
        cached = Response("hi")
        for key, value in [("vary", "Accept"), ("vary", "Accept-Language"), ("link", "</x>"), ("link", "</y>")]:
            cached.headers.append(key, value)

        @gateway.document("/reused")
        async def reused(_):
            return cached

        for method, origin in zip(["GET", "HEAD"], origins):
            res = await gateway.handle(request("/reused", method=method, headers={"origin": origin}))
            assert res.headers["access-control-allow-origin"] == origin
            assert set(res.headers["vary"].split(", ")) == {"Origin", "Accept", "Accept-Language"}
            assert res.headers.getlist("link") == ["</x>", "</y>"]
        assert "access-control-allow-origin" not in cached.headers
        fields = markdown_headers("hi", headers=cached.headers)
        assert fields["link"] == "</x>, </y>"
        assert fields["vary"] == "Accept, Accept-Language"
    asyncio.run(run())


def test_discovery_links_are_ascii_and_invalid_server_cards_fail_at_startup():
    gateway = app(base_path="/shop", server_card_url="info")
    assert mcp_server_card_url(gateway) == URL + "/shop/info"
    fields = agent_discovery_headers(gateway, markdown_url="/日本/%E5%8C%97?q=café")
    assert "/%E6%97%A5%E6%9C%AC/%E5%8C%97?q=caf%C3%A9" in fields["link"]
    assert fields["link"].isascii()
    for url in ("https://good.example:abc", "https://u@host.example", "data:bad", "/a\nb"):
        with pytest.raises(ConfigurationError):
            app(server_card_url=url)


def test_tls_context_initializes_off_loop_once_and_rejects_compression_before_decoding(monkeypatch):
    observed = []
    create = httpx.create_ssl_context
    monkeypatch.setattr(_http_pool, "_tls", None)

    def record(**kwargs):
        observed.append(threading.get_ident())
        return create(**kwargs)

    monkeypatch.setattr(httpx, "create_ssl_context", record)

    class Unread(httpx.AsyncByteStream):
        async def __aiter__(self):
            pytest.fail("unexpected read")
            yield b"never"

    async def run():
        contexts = await asyncio.gather(*(_http_pool.tls_context() for _ in range(4)))
        assert len(observed) == 1 and observed[0] != threading.get_ident()
        assert all(item is contexts[0] for item in contexts)
        for header in ({"content-encoding": "gzip"}, {"content-length": "512"}):
            value = httpx.Response(200, headers=header, stream=Unread())
            with pytest.raises(ValueError):
                _ = [v async for v in _http_pool.chunks(value, 100)]
    asyncio.run(run())


def test_only_transport_connection_failures_advance_to_another_approved_address(monkeypatch):
    async def run():
        addresses = ["198.51.100.3", "198.51.100.4"]
        seen = []

        async def lookup(*args, **kwargs):
            return [(None, None, None, None, (host, 443)) for host in addresses]

        monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", lookup)
        monkeypatch.setattr(_public, "public_address", lambda x: x.startswith("198.51.100."))

        async def intercept(_transport, req):
            seen.append(req.url.host)
            assert req.extensions["sni_hostname"] == req.headers["host"] == "fixture.example"
            assert req.headers["user-agent"] == _http_pool.USER_AGENT
            if len(seen) == 1:
                raise fail("fixture")
            return httpx.Response(200, content=b"{}")

        monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", intercept)
        for fail in (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadError):
            seen.clear()
            req = httpx.Request("POST", URL + "/rpc", json={})
            async with _public.public_client(req, 1) as client:
                if fail == httpx.ReadError:
                    with pytest.raises(fail):
                        await client.send(req)
                    assert seen == addresses[:1]
                else:
                    assert (await client.send(req)).status_code == 200
                    assert seen == addresses
            assert str(req.url) == URL + "/rpc"

        addresses.append("127.0.0.1")
        seen.clear()
        with pytest.raises(PermissionError):
            async with _public.public_client(httpx.Request("GET", URL), 1):
                pytest.fail("all addresses must be checked before connecting")
        assert not seen
    asyncio.run(run())


def test_only_federated_text_repairs_unpaired_surrogates():
    body = br'{"values":["\ud800","\udfff","\ud83d\ude00","\\ud800"]}'
    assert _parse(body)["values"] == ["\ufffd", "\ufffd", "\U0001f600", r"\ud800"]
    with pytest.raises(ValueError):
        strict_json(body)
    with pytest.raises(ValueError):
        _parse(br'{"\ud800":"x"}')


def test_markdown_negotiates_across_split_accept_lines_and_rejects_ambiguous_paths():
    from agentgate_connect.guides import clean_metadata
    from agentgate_connect.links import negotiate_markdown
    assert clean_metadata("\ufefffirst\ufeff last") == "first last"
    gateway = app(guides={"agents": True})
    for path in ("/.//elsewhere.example/r.md", "/folder/..//elsewhere.example/doc", "/%2e//elsewhere.example/"):
        with pytest.raises(ValueError):
            agent_discovery_headers(gateway, markdown_url=path)

    async def run():
        req = request("/agents")
        req.scope["headers"].extend([(b"accept", b"text/html;q=0.2"), (b"accept", b"text/markdown")])
        assert (await gateway.handle(req)).headers["content-type"].startswith("text/markdown")
        assert (await negotiate_markdown(req, lambda _: "menu")).body == b"menu"
    asyncio.run(run())


def test_ucp_callbacks_receive_all_fields_and_loopback_continuations_are_origin_bound():
    from agentgate_connect.ucp import create_ucp_gateway, UcpCommerce
    from agentgate_connect._ucp_catalog import CONTRACT

    async def run():
        origin = "http://localhost:8134"
        platform = "https://assistant.example/.well-known/ucp"
        key = "36da7511-0286-47b0-a3d1-5c08a7703ec0"
        visited = []
        totals = [dict(type="total", amount=2000)]
        line = dict(id="line", item=dict(id="loaf", title="Bread", price=1000), quantity=2, totals=totals)

        async def authorize(ctx):
            visited.append(ctx.headers)
            return "fixture"

        async def execute_once(_, write):
            return await write()

        async def cart(ctx):
            return dict(id="basket", currency="USD", line_items=[line], totals=totals, continue_url=link)

        shop = create_ucp_gateway(site=origin, platforms={platform: {"ucp": CONTRACT["profile"]}},
                                  commerce=UcpCommerce(authorize=authorize, execute_once=execute_once, cart={"create": cart}))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=shop), base_url=origin) as c:
            headers=[("ucp-agent", f'profile="{platform}"'), ("idempotency-key", key), ("request-id", key),
                     ("signature-input", "one"), ("signature-input", "two"), ("x-example", "a"), ("x-example", "b"),
                     ("cookie", "a=b"), ("cookie", "c=d")]
            for link, status in ((origin+"/review", 201), ("http://localhost:8100/review", 500),
                                 ("http://elsewhere.example/review", 500)):
                result = await c.post("/ucp/carts", json={"line_items": [{"item": {"id": "loaf"}, "quantity": 2}]},
                                      headers=headers)
                assert result.status_code == status, result.text
            assert visited[0]["signature-input"] == "one, two"
            assert visited[0]["x-example"] == "a, b"
            assert visited[0]["cookie"] == "a=b; c=d"
    asyncio.run(run())

"""Same-origin discovery, storefront evidence and independent readiness assessments."""

from __future__ import annotations

import re
from itertools import islice
from urllib.parse import quote, urlsplit

from ._assessments import assess
from ._protocol import DoctorReport, inspect_mcp
from ._site_document import (
    _DOCUMENT_TYPES,
    Document,
    _front_links,
    _media,
    _same_url,
    _valid_document,
    _varies,
    _view,
)
from ._transport import Http, Page, absolute, origin
from ._ucp import check_profile


def _schema_key(value, context="schema"):
    """Compare schema sets without reordering prefixItems or literal data."""
    if isinstance(value, list):
        child = "schema" if context in ("schema", "schemas") else "data"
        items = [_schema_key(item, child) for item in value]
        if context in ("schemas", "values"):
            items.sort()
        return "array", tuple(items)
    if not isinstance(value, dict):
        return ("number" if type(value) in (int, float) else type(value).__name__), value

    def nested(key):
        if context == "map":
            return "schema"
        if context == "dependentRequired":
            return "values"
        if context != "schema":
            return "data"
        if key in ("properties", "patternProperties", "$defs", "definitions", "dependentSchemas"):
            return "map"
        if key == "dependentRequired":
            return key
        if key in ("allOf", "anyOf", "oneOf"):
            return "schemas"
        if key in ("required", "type", "enum"):
            return "values"
        if key in (
            "additionalProperties",
            "unevaluatedProperties",
            "propertyNames",
            "items",
            "prefixItems",
            "additionalItems",
            "unevaluatedItems",
            "contains",
            "not",
            "if",
            "then",
            "else",
            "contentSchema",
        ):
            return "schema"
        return "data"

    return "object", tuple((key, _schema_key(value[key], nested(key))) for key in sorted(value))


def _remote(card, base, preferred):
    """Keep the URL and protocol list from the same matching card entry."""
    entries = card.get("remotes") or [card.get("transport")]
    first = ("", [])
    target = absolute(base, preferred) if preferred else ""
    if isinstance(entries, list):
        for item in entries:
            if (
                not isinstance(item, dict)
                or item.get("type", "streamable-http") != "streamable-http"
            ):
                continue
            try:
                address = absolute(base, item.get("url"))
            except ValueError:
                continue
            candidate = (
                address,
                item.get("supportedProtocolVersions", card.get("supportedProtocolVersions", [])),
            )
            if address == target:
                return candidate
            if not first[0] or (
                origin(first[0]) != origin(base) and origin(address) == origin(base)
            ):
                first = candidate
    return first


def _entry_allowed(path, media, disabled):
    if path == "/.well-known/ucp":
        return False
    if "a2a" in disabled and (
        media == _DOCUMENT_TYPES["a2a.agent-card"]
        or path.endswith(("/agent-card.json", "/agent.json"))
    ):
        return False
    if "mcp" in disabled and (
        media == _DOCUMENT_TYPES["mcp.connection-card"]
        or path.endswith(("/mcp", "/mcp-server-card.json", "/mcp/server-card.json"))
    ):
        return False
    return not (
        "llmsTxt" in disabled
        and path.endswith("/llms.txt")
        or "guides" in disabled
        and path.endswith(("/agents", "/agents.md"))
    )


async def inspect_site(report: DoctorReport, http: Http, options):
    url = http.url
    base = http.origin
    try:
        home = await http.fetch(
            url, headers={"accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"}
        )
        if 300 <= home.status < 400 and home.headers.get("location"):
            raise ValueError()
    except (OSError, ValueError, TimeoutError):
        report.incomplete = True
        report.add("home.reachable", False)
        return
    report.add("home.reachable", True)
    report.add("home.status", home.status == 200, f"HTTP {home.status}")
    report.add("home.content-type", "pass" if "html" in home.media else "warn")
    doc = Document(home)
    disabled = set(options.disable)

    async def get(ref, *, method="GET", headers=None, anonymous=False):
        try:
            address = absolute(url, ref)
            if origin(address) != base and not options.allow_cross_origin:
                raise PermissionError()
            return await http.fetch(address, method, headers, anonymous=anonymous)
        except (ValueError, OSError, TimeoutError):
            return Page(0, "", home.headers.__class__())

    async def document(ref):
        page = await get(ref, anonymous=True)
        try:
            return page.json(), page.address
        except (ValueError, RecursionError):
            return {}, page.address

    counts = {}

    def inspect_document(page, label, advertised=True):
        if options.front_door and (advertised or page.status == 200):
            counts[label] = counts.get(label, 0) + 1
            suffix = "" if counts[label] == 1 else "." + str(counts[label])
            report.add(
                "front-door.document." + label + suffix,
                _valid_document(page, label),
                f"HTTP {page.status}",
            )

    async def cors(ref, label):
        if not options.origin:
            return
        plain = await get(ref, anonymous=True)
        compare = await get(ref, headers={"origin": options.origin}, anonymous=True)
        allowed = origin(options.origin) == base or compare.headers.get(
            "access-control-allow-origin"
        ) in (options.origin, "*")
        report.add(
            "origin." + label,
            _valid_document(plain, label)
            and _valid_document(compare, label)
            and plain.body == compare.body
            and allowed,
        )

    def discovery(label, source, page, *, via=""):
        """Keep a reachable transport distinct from a link surviving text extraction."""
        linked = source or ("conventional-fallback" if 0 < page.status < 400 else via)
        report.add(
            "discovery." + label,
            "pass" if linked == "body-link" else "warn" if linked else "skip",
            linked,
        )
        if linked:
            ok = page.status == 200
            if label == "guides.agents":
                ok &= page.media in ("text/html", "application/xhtml+xml")
            if label == "mcp.endpoint":
                ok |= 400 <= page.status < 500 and page.status != 404
            report.add("fetch." + label, ok, f"HTTP {page.status}")

    llms = ""
    guide = None
    for area, path, label in (
        ("llmsTxt", "/llms.txt", "llms-txt"),
        ("guides", "/agents", "guides.agents"),
        ("guides", "/agents.md", "guides.agents-md"),
        ("a2a", "/.well-known/agent-card.json", "a2a.agent-card"),
    ):
        if area in disabled:
            report.add("discovery." + label, "skip", "Surface disabled")
            continue
        ref, src = doc.link("llms-txt" if area == "llmsTxt" else "-", path)
        page = await get(ref or path)
        valid = page.status == 200 and bool(page.body.strip())
        if area == "a2a" and valid:
            try:
                valid = isinstance(page.json().get("skills"), list)
            except ValueError:
                valid = False
        elif path == "/agents":
            valid &= page.media in ("text/html", "application/xhtml+xml")
        else:
            valid &= page.media in ("text/plain", "text/markdown")
        inspect_document(page, label, bool(ref))
        discovery(label, src, page)
        if area == "guides" and page.status == 200:
            guide = page
        if area == "llmsTxt" and valid:
            llms = page.body
        if valid and path != "/agents":
            await cors(ref or path, label)

    markdown = ""
    if options.front_door:
        md = await get(url, headers={"accept": "text/markdown"})
        markdown = md.body if _valid_document(md, "guides.agents-md") else ""
        head = await get(url, method="HEAD", headers={"accept": "text/html"})
        report.add("front-door.links", _front_links(url, home, head, doc, disabled))
        md_head = await get(url, method="HEAD", headers={"accept": "text/markdown"})
        ok = (
            bool(markdown)
            and md_head.status == 200
            and md_head.media == "text/markdown"
            and _varies(md)
            and _varies(md_head)
        )
        report.add("front-door.markdown", ok)
        if ok:
            tokens = [p.headers.get("x-markdown-tokens") for p in (md, md_head)]
            count = tokens[0] or ""
            report.add(
                "front-door.tokens",
                "warn"
                if tokens == [None, None]
                else count == tokens[1]
                and bool(re.fullmatch(r"[1-9][0-9]{0,15}", count))
                and int(count) <= 2**53 - 1,
            )
    if options.storefront:
        alternate, _ = doc.link("alternate", media="text/markdown")
        linked = (
            await get(alternate, anonymous=True, headers={"accept": "text/markdown"})
            if alternate
            else None
        )
        content = linked.body if linked and _valid_document(linked, "guides.agents-md") else ""
        doc.storefront(report, content, bool(alternate and not content.strip()))

    catalog_link, catalog_source = doc.link("ai-catalog", "/.well-known/ai-catalog.json")
    catalog_base = ""
    catalog = {}
    fetched = {}
    advertised_profile = False
    if "aiCatalog" in disabled:
        report.add("discovery.ai-catalog", "skip", "Surface disabled")
    else:
        ref = catalog_link or "/.well-known/ai-catalog.json"
        page = await get(ref)
        catalog_base = page.address
        discovery("ai-catalog", catalog_source, page)
        inspect_document(page, "ai-catalog", bool(catalog_link))
        try:
            catalog = page.json()
        except (ValueError, RecursionError):
            pass
        entries = catalog.get("entries")
        if page.status == 200 or catalog_link:
            await cors(ref, "ai-catalog")
            report.add("catalog.entries", isinstance(entries, list) and bool(entries))
        for entry in (entries if isinstance(entries, list) else [])[:64]:
            if (
                not isinstance(entry, dict)
                or not isinstance(entry.get("type"), str)
                or not entry.get("url")
            ):
                continue
            media = _media(entry["type"])
            if (
                not re.fullmatch(r"[a-z0-9+!#$&^_.-]+/[a-z0-9+!#$&^_.-]+", media)
                or len(media) > 128
            ):
                report.add("catalog.entry.invalid", False)
                continue
            key = "catalog.entry." + re.sub(r"[^a-z0-9+.-]+", "-", media)
            try:
                address = absolute(catalog_base, entry["url"])
            except ValueError:
                report.add(key, False)
                continue
            advertised_profile |= _same_url(url, address, "/.well-known/ucp")
            if not _entry_allowed(urlsplit(address).path, media, disabled):
                continue
            if address not in fetched:
                fetched[address] = await get(address, headers={"accept": "*/*"})
            item = fetched[address]
            report.add(key, item.status == 200 and item.media == media, f"HTTP {item.status}")
            if media == _DOCUMENT_TYPES["mcp.connection-card"]:
                inspect_document(item, "mcp.connection-card")
                await cors(address, "mcp.connection-card")
            elif media == _DOCUMENT_TYPES["a2a.agent-card"] and not _same_url(
                url, address, "/.well-known/agent-card.json"
            ):
                inspect_document(item, "a2a.agent-card")
                await cors(address, "a2a.agent-card")
        if isinstance(entries, list) and len(entries) > 64:
            report.add("catalog.limit", "warn", "Only the first 64 entries were checked")
    if (
        options.front_door
        and "ucp" not in disabled
        and set(("llmsTxt", "guides", "aiCatalog", "mcp", "a2a")) - disabled
    ):
        target = "/.well-known/ucp"
        advertised = any(link.valid and _same_url(url, link.href, target) for link in doc.links)
        advertised |= advertised_profile
        check_profile(
            report,
            await get(target, anonymous=True, headers={"accept": "application/json"}),
            advertised,
            url,
        )
    if "mcp" in disabled:
        report.add("discovery.mcp.endpoint", "skip", "Surface disabled")
        report.add("discovery.mcp.tool-card", "skip", "Surface disabled")
        report.add("mcp.handshake", "skip")
        assess(report, "disabled")
        return
    selected, source = doc.link("mcp", "/mcp")
    entries = catalog.get("entries")
    cards = (
        e
        for e in (entries[:64] if isinstance(entries, list) else [])
        if isinstance(e, dict)
        and isinstance(e.get("type"), str)
        and e["type"].partition(";")[0].strip().lower() == "application/mcp-server-card+json"
    )
    card_url = remote = ""
    versions = []
    preferred = selected if any(link.valid and link.href == selected for link in doc.links) else ""
    declared = any(
        link.rel == "mcp" and link.valid and link.href == preferred for link in doc.links
    )
    # A local package can precede the HTTP server in a catalog.
    for entry in islice(cards, 8):
        ref = entry.get("url")
        card_base = catalog_base
        if isinstance(ref, str) and ref:
            card_url = ref
            try:
                page = fetched[absolute(catalog_base, ref)]
                card_base = page.address
                card = page.json()
            except (ValueError, KeyError, RecursionError):
                continue
        else:
            card = entry.get("data")
        if not isinstance(card, dict):
            continue
        address, supported = _remote(card, card_base, preferred)
        if not address:
            continue
        exact = address == preferred
        if exact or not remote or (origin(remote) != base and origin(address) == base):
            remote, versions = address, supported
        if exact or (not preferred and origin(remote) == base):
            break
    catalog_remote = remote
    alias_page = await get("/.well-known/mcp/server-card.json", anonymous=True)
    try:
        alias = alias_page.json()
    except ValueError:
        alias = {}
    alias_url, alias_versions = _remote(alias, alias_page.address, preferred)
    if not remote and not card_url:
        remote, versions = alias_url, alias_versions
    tool_link, tool_source = doc.link("-", "/.well-known/mcp-server-card.json")
    tool_page = await get(tool_link or "/.well-known/mcp-server-card.json")
    discovery("mcp.tool-card", tool_source, tool_page)
    inspect_document(tool_page, "mcp.tool-card", bool(tool_link))
    try:
        tool_card = tool_page.json()
    except (ValueError, RecursionError):
        tool_card = {}
    target = preferred
    if remote and (
        not preferred or origin(remote) == base and (not declared or origin(preferred) != base)
    ):
        target = remote
    tool_remote, _ = _remote(tool_card, tool_page.address, target)
    endpoint = target or tool_remote
    conventional = not endpoint and not selected
    if conventional:
        endpoint = absolute(home.address, "mcp")
    body_link = bool(endpoint) and any(
        link.source == "body-link" and not link.hidden and link.href == endpoint
        for link in doc.links
    )
    if endpoint != selected:
        source = ""
    elif body_link:
        source = "body-link"
    signals = [
        src
        for src in ("head-metadata", "http-header")
        if any(
            link.rel == "mcp" and link.source == src and link.href == endpoint for link in doc.links
        )
    ]
    if catalog_remote and catalog_remote == endpoint and catalog_link:
        signals.append("ai-catalog")
    elif tool_link and tool_remote and tool_remote == endpoint and not catalog_remote:
        signals.append("server-card")
    via = (
        "ai-catalog"
        if catalog_remote
        else ((tool_source or "conventional-fallback") if remote or tool_remote else "")
    )
    missing = False
    if not endpoint:
        report.add("discovery.mcp.endpoint", False, "Invalid advertised endpoint")
    elif origin(endpoint) == base or options.allow_cross_origin:
        probe = await get(endpoint)
        if conventional and probe.status == 404 and endpoint != absolute(url, "/mcp"):
            endpoint = absolute(url, "/mcp")
            probe = await get(endpoint)
        if conventional and probe.status == 405 and probe.address == endpoint:
            allowed = probe.headers.get("allow")
            if allowed is None or any(
                method.strip().upper() == "POST" for method in allowed.split(",")
            ):
                via = "conventional-fallback"
        discovery("mcp.endpoint", source, probe, via=via)
        missing = not source and not via and (probe.status in (0, 404, 405) or probe.status >= 500)
    else:
        report.add("discovery.mcp.endpoint", "skip", "Off-origin endpoint")
    if options.domain_root:
        root, root_base = (
            await document("/.well-known/ai-catalog.json")
            if "aiCatalog" not in disabled
            else ({}, "")
        )
        urls: set[str] = set()
        targets = []

        def add_remotes(data):
            for item in (
                data.get("remotes", [])
                if isinstance(data, dict) and isinstance(data.get("remotes"), list)
                else []
            ):
                if isinstance(item, dict) and item.get("type") == "streamable-http":
                    try:
                        ref = item.get("url")
                        if isinstance(ref, str) and urlsplit(ref).scheme:
                            urls.add(absolute(url, ref))
                    except ValueError:
                        continue

        for e in root["entries"][:64] if isinstance(root.get("entries"), list) else []:
            if isinstance(e, dict) and e.get("type") == "application/mcp-server-card+json":
                if "data" in e and "url" not in e:
                    add_remotes(e["data"])
                elif "data" not in e and isinstance(e.get("url"), str) and len(targets) < 8:
                    try:
                        ref = absolute(root_base, e["url"])
                    except ValueError:
                        continue
                    if ref not in targets:
                        targets.append(ref)
        for target in targets:
            data, _ = await document(target)
            add_remotes(data)
        primary = endpoint in urls
        urls.clear()
        add_remotes(alias)
        fallback = endpoint in urls
        report.add(
            "domain-root.mcp",
            "pass"
            if primary or (fallback and "aiCatalog" in disabled)
            else "warn"
            if fallback
            else "fail",
        )
        report.add(
            "domain-root.alias",
            "pass" if fallback else "skip" if alias_page.status == 404 else "warn",
        )
    http.url = endpoint
    names: dict = {}
    if not endpoint or not selected and card_url and not remote:
        report.add(
            "mcp.handshake", False, "Invalid or unavailable advertised server card or endpoint"
        )
        outcome = "handshake-failed"
    elif missing:
        report.add("mcp.handshake", "skip", "No MCP endpoint advertised or found")
        outcome = "no-endpoint"
        if options.expect_tools:
            report.add("mcp.expected-tools", False)
    elif origin(endpoint) != base and not options.allow_cross_origin:
        if remote or tool_remote:
            report.add("mcp.connection-card", "warn", "Off-origin endpoint")
        report.add("mcp.handshake", "skip", "Off-origin endpoint")
        if options.registry:
            report.add("registry.mcp", False, "Cannot verify an off-origin endpoint")
        outcome = "off-origin"
    else:
        names = await inspect_mcp(report, http, options.expect_tools)
        listed = any(
            c.id == "mcp.tools-list" and c.status in ("pass", "warn") for c in report.checks
        )
        no_tools = any(c.id == "mcp.tools-list" and c.status == "skip" for c in report.checks)
        outcome = (
            "ready"
            if listed
            else "no-tools"
            if no_tools
            else "unauthorized"
            if http.denied == 401
            else "forbidden"
            if http.denied
            else ("listing-failed" if report.handshake else "handshake-failed")
        )
        if card_url or remote:
            report.add(
                "mcp.connection-card",
                bool(remote)
                and remote == endpoint
                and isinstance(versions, list)
                and all(isinstance(v, str) and v.strip() for v in versions)
                and (not versions or report.handshake.get("protocolVersion") in versions),
            )
        if listed and guide:
            mentioned = (
                re.findall(r"<li><code>([^<\s(]+)", guide.body)
                if "html" in guide.media
                else re.findall(
                    r"(?m)^[ \t]*-[ \t]+([A-Za-z0-9_.-]+)(?:[ \t]+\([^\n)]*\))?:", guide.body
                )
            )
            report.add("guide.tools-match", set(mentioned) <= names.keys())
        if listed and (tool_card or tool_link):
            entries = tool_card.get("tools")
            match = (
                (not tool_remote or absolute(url, tool_remote) == endpoint)
                and isinstance(entries, list)
                and len(entries) == len(names)
                and all(
                    isinstance(t, dict)
                    and isinstance(t.get("name"), str)
                    and t["name"] in names
                    and all(
                        (k in t) == (k in names[t["name"]])
                        and _schema_key(t.get(k), context)
                        == _schema_key(names[t["name"]].get(k), context)
                        for k, context in (
                            ("inputSchema", "schema"),
                            ("outputSchema", "schema"),
                            ("annotations", "data"),
                        )
                    )
                    for t in entries
                )
            )
            report.add(
                "mcp.tool-card-matches",
                bool(match and len({t["name"] for t in entries}) == len(names)),
            )
        if options.registry:
            remote_url = (
                "https://registry.modelcontextprotocol.io/v0.1/servers/"
                + quote(options.registry, safe="")
                + "/versions/latest"
            )
            try:
                listing = (await http.fetch(remote_url, anonymous=True, registry=True)).json()
            except (OSError, TimeoutError, ValueError):
                listing = {}
            reg = listing.get("server", {})
            metadata = listing.get("_meta")
            meta = (
                metadata.get("io.modelcontextprotocol.registry/official")
                if isinstance(metadata, dict)
                else None
            )
            report.add(
                "registry.mcp",
                isinstance(reg, dict)
                and isinstance(meta, dict)
                and reg.get("name") == options.registry
                and isinstance(reg.get("remotes"), list)
                and isinstance(reg.get("version"), str)
                and bool(reg["version"].strip())
                and meta.get("status") == "active"
                and meta.get("isLatest", True) is True
                and any(
                    isinstance(r, dict)
                    and r.get("type") == "streamable-http"
                    and r.get("url") == endpoint
                    for r in reg.get("remotes", [])
                ),
            )
    if outcome == "off-origin" and options.expect_tools:
        report.add("mcp.expected-tools", False)
    body = _view(" ".join(doc.visible), endpoint, body_link)
    if home.status != 200:
        signals.clear()
    if home.status != 200 or "html" not in home.media:
        body = "unavailable"
    md_view = _view(markdown, endpoint, markdown=True) if options.front_door else "skip"
    assess(
        report,
        outcome,
        signals=signals,
        html=body,
        markdown=md_view,
        llms="skip" if "llmsTxt" in disabled else _view(llms, endpoint, markdown=True),
        expected=bool(options.expect_tools),
    )

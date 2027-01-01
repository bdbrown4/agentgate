"""Same-origin discovery, storefront evidence and independent readiness assessments."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING
from urllib.parse import quote, urlsplit

import httpx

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
from ._site_endpoints import Catalog, Endpoint, declared_remotes, page_data, select_endpoint
from ._transport import Http, Page, absolute, origin
from ._ucp import check_profile

if TYPE_CHECKING:
    from .doctor import Doctor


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


async def inspect_site(report: DoctorReport, http: Http, options: Doctor) -> None:
    url = http.url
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
    inspection = _SiteInspection(report, http, options, home)
    await inspection.run()


class _SiteInspection:
    """One run shares a request budget, a fixed origin and a sequence of named checks."""

    def __init__(self, report: DoctorReport, http: Http, options: Doctor, home: Page):
        self.report = report
        self.http = http
        self.options = options
        self.home = home
        self.doc = Document(home)
        self.disabled = set(options.disable)
        # The transport switches to the chosen endpoint only for the handshake.
        self.url = http.url
        self.base = http.origin
        self.counts: dict[str, int] = {}

    async def run(self) -> None:
        llms, guide = await self._guides()
        markdown = await self._front_door() if self.options.front_door else ""
        if self.options.storefront:
            await self._storefront()
        catalog = await self._catalog()
        await self._profile(catalog)

        report = self.report
        if "mcp" in self.disabled:
            report.add("discovery.mcp.endpoint", "skip", "Surface disabled")
            report.add("discovery.mcp.tool-card", "skip", "Surface disabled")
            report.add("mcp.handshake", "skip")
            assess(report, "disabled")
            return

        alias = await self._get("/.well-known/mcp/server-card.json", anonymous=True)
        tool_page = await self._tool_card()
        evidence = select_endpoint(self.doc, self.base, catalog, alias, tool_page)
        endpoint, missing = await self._probe(evidence)
        if self.options.domain_root:
            await self._domain_root(alias, endpoint)
        outcome = await self._connection(evidence, endpoint, missing, guide)
        self._assess(outcome, endpoint, evidence, markdown, llms)

    async def _get(self, ref: str, *, method="GET", headers=None, anonymous=False) -> Page:
        try:
            address = absolute(self.url, ref)
            if origin(address) != self.base and not self.options.allow_cross_origin:
                raise PermissionError()
            return await self.http.fetch(address, method, headers, anonymous=anonymous)
        except (ValueError, OSError, TimeoutError):
            return Page(0, "", httpx.Headers())

    def _inspect_document(self, page: Page, label: str, advertised: bool = True) -> None:
        if self.options.front_door and (advertised or page.status == 200):
            count = self.counts.get(label, 0) + 1
            self.counts[label] = count
            suffix = "" if count == 1 else f".{count}"
            self.report.add(
                "front-door.document." + label + suffix,
                _valid_document(page, label),
                f"HTTP {page.status}",
            )

    async def _cors(self, ref: str, label: str) -> None:
        if not self.options.origin:
            return
        plain = await self._get(ref, anonymous=True)
        compare = await self._get(ref, headers={"origin": self.options.origin}, anonymous=True)
        allowed = origin(self.options.origin) == self.base or compare.headers.get(
            "access-control-allow-origin"
        ) in (self.options.origin, "*")
        self.report.add(
            "origin." + label,
            _valid_document(plain, label)
            and _valid_document(compare, label)
            and plain.body == compare.body
            and allowed,
        )

    def _discovery(self, label: str, source: str, page: Page, *, via: str = "") -> None:
        """Keep a reachable transport distinct from a link surviving text extraction."""
        linked = source or ("conventional-fallback" if 0 < page.status < 400 else via)
        self.report.add(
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
            self.report.add("fetch." + label, ok, f"HTTP {page.status}")

    async def _guides(self) -> tuple[str, Page | None]:
        llms = ""
        guide = None
        for area, path, label in (
            ("llmsTxt", "/llms.txt", "llms-txt"),
            ("guides", "/agents", "guides.agents"),
            ("guides", "/agents.md", "guides.agents-md"),
            ("a2a", "/.well-known/agent-card.json", "a2a.agent-card"),
        ):
            if area in self.disabled:
                self.report.add("discovery." + label, "skip", "Surface disabled")
                continue
            ref, src = self.doc.link("llms-txt" if area == "llmsTxt" else "-", path)
            page = await self._get(ref or path)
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
            self._inspect_document(page, label, bool(ref))
            self._discovery(label, src, page)
            if area == "guides" and page.status == 200:
                guide = page
            if area == "llmsTxt" and valid:
                llms = page.body
            if valid and path != "/agents":
                await self._cors(ref or path, label)

        return llms, guide

    async def _front_door(self) -> str:
        report, url = self.report, self.url
        md = await self._get(url, headers={"accept": "text/markdown"})
        markdown = md.body if _valid_document(md, "guides.agents-md") else ""
        head = await self._get(url, method="HEAD", headers={"accept": "text/html"})
        report.add("front-door.links", _front_links(url, self.home, head, self.doc, self.disabled))
        md_head = await self._get(url, method="HEAD", headers={"accept": "text/markdown"})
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
        return markdown

    async def _storefront(self) -> None:
        alternate, _ = self.doc.link("alternate", media="text/markdown")
        linked = (
            await self._get(alternate, anonymous=True, headers={"accept": "text/markdown"})
            if alternate
            else None
        )
        content = linked.body if linked and _valid_document(linked, "guides.agents-md") else ""
        self.doc.storefront(self.report, content, bool(alternate and not content.strip()))

    async def _catalog(self) -> Catalog:
        report = self.report
        link, source = self.doc.link("ai-catalog", "/.well-known/ai-catalog.json")
        catalog = Catalog(link)
        if "aiCatalog" in self.disabled:
            report.add("discovery.ai-catalog", "skip", "Surface disabled")
            return catalog

        ref = link or "/.well-known/ai-catalog.json"
        page = await self._get(ref)
        catalog.address = page.address
        self._discovery("ai-catalog", source, page)
        self._inspect_document(page, "ai-catalog", bool(link))
        entries = page_data(page).get("entries")
        if page.status == 200 or link:
            await self._cors(ref, "ai-catalog")
            report.add("catalog.entries", isinstance(entries, list) and bool(entries))
        if not isinstance(entries, list):
            return catalog
        catalog.entries = entries
        for entry in entries[:64]:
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
                address = absolute(catalog.address, entry["url"])
            except ValueError:
                report.add(key, False)
                continue
            catalog.advertised_profile |= _same_url(self.url, address, "/.well-known/ucp")
            if not _entry_allowed(urlsplit(address).path, media, self.disabled):
                continue
            if address not in catalog.fetched:
                catalog.fetched[address] = await self._get(address, headers={"accept": "*/*"})
            item = catalog.fetched[address]
            report.add(key, item.status == 200 and item.media == media, f"HTTP {item.status}")
            if media == _DOCUMENT_TYPES["mcp.connection-card"]:
                self._inspect_document(item, "mcp.connection-card")
                await self._cors(address, "mcp.connection-card")
            elif media == _DOCUMENT_TYPES["a2a.agent-card"] and not _same_url(
                self.url, address, "/.well-known/agent-card.json"
            ):
                self._inspect_document(item, "a2a.agent-card")
                await self._cors(address, "a2a.agent-card")
        if len(entries) > 64:
            report.add("catalog.limit", "warn", "Only the first 64 entries were checked")
        return catalog

    async def _profile(self, catalog: Catalog) -> None:
        if not self.options.front_door or "ucp" in self.disabled:
            return
        if not {"llmsTxt", "guides", "aiCatalog", "mcp", "a2a"} - self.disabled:
            return
        target = "/.well-known/ucp"
        advertised = catalog.advertised_profile or any(
            link.valid and _same_url(self.url, link.href, target) for link in self.doc.links
        )
        check_profile(
            self.report,
            await self._get(target, anonymous=True, headers={"accept": "application/json"}),
            advertised,
            self.url,
        )

    async def _tool_card(self) -> Page:
        path = "/.well-known/mcp-server-card.json"
        link, source = self.doc.link("-", path)
        page = await self._get(link or path)
        self._discovery("mcp.tool-card", source, page)
        self._inspect_document(page, "mcp.tool-card", bool(link))
        return page

    async def _probe(self, evidence: Endpoint) -> tuple[str, bool]:
        """Only an unadvertised endpoint can be missing without failing the connection check."""
        endpoint = evidence.url
        if not endpoint:
            self.report.add("discovery.mcp.endpoint", False, "Invalid advertised endpoint")
            return endpoint, False
        if origin(endpoint) != self.base and not self.options.allow_cross_origin:
            self.report.add("discovery.mcp.endpoint", "skip", "Off-origin endpoint")
            return endpoint, False

        via = evidence.via
        probe = await self._get(endpoint)
        if evidence.conventional and probe.status == 404 and endpoint != absolute(self.url, "/mcp"):
            endpoint = absolute(self.url, "/mcp")
            probe = await self._get(endpoint)
        if evidence.conventional and probe.status == 405 and probe.address == endpoint:
            allowed = probe.headers.get("allow")
            if allowed is None or any(
                method.strip().upper() == "POST" for method in allowed.split(",")
            ):
                via = "conventional-fallback"
        self._discovery("mcp.endpoint", evidence.source, probe, via=via)
        unavailable = probe.status in (0, 404, 405) or probe.status >= 500
        return endpoint, not evidence.source and not via and unavailable

    async def _domain_root(self, alias: Page, endpoint: str) -> None:
        urls: set[str] = set()
        targets: list[str] = []
        if "aiCatalog" not in self.disabled:
            root = await self._get("/.well-known/ai-catalog.json", anonymous=True)
            entries = page_data(root).get("entries")
            for entry in entries[:64] if isinstance(entries, list) else []:
                if (
                    not isinstance(entry, dict)
                    or entry.get("type") != "application/mcp-server-card+json"
                ):
                    continue
                if "data" in entry and "url" not in entry:
                    urls.update(declared_remotes(entry["data"], self.url))
                elif "data" not in entry and isinstance(entry.get("url"), str) and len(targets) < 8:
                    try:
                        ref = absolute(root.address, entry["url"])
                    except ValueError:
                        continue
                    if ref not in targets:
                        targets.append(ref)
        for target in targets:
            page = await self._get(target, anonymous=True)
            urls.update(declared_remotes(page_data(page), self.url))

        fallback = endpoint in declared_remotes(page_data(alias), self.url)
        if endpoint in urls or (fallback and "aiCatalog" in self.disabled):
            status = "pass"
        else:
            status = "warn" if fallback else "fail"
        self.report.add("domain-root.mcp", status)
        self.report.add(
            "domain-root.alias", "pass" if fallback else "skip" if alias.status == 404 else "warn"
        )

    async def _connection(
        self, evidence: Endpoint, endpoint: str, missing: bool, guide: Page | None
    ) -> str:
        report, options = self.report, self.options
        self.http.url = endpoint
        if not endpoint or evidence.invalid_card:
            report.add(
                "mcp.handshake", False, "Invalid or unavailable advertised server card or endpoint"
            )
            return "handshake-failed"
        if missing:
            report.add("mcp.handshake", "skip", "No MCP endpoint advertised or found")
            if options.expect_tools:
                report.add("mcp.expected-tools", False)
            return "no-endpoint"
        if origin(endpoint) != self.base and not options.allow_cross_origin:
            if evidence.remote or evidence.tool_remote:
                report.add("mcp.connection-card", "warn", "Off-origin endpoint")
            report.add("mcp.handshake", "skip", "Off-origin endpoint")
            if options.registry:
                report.add("registry.mcp", False, "Cannot verify an off-origin endpoint")
            if options.expect_tools:
                report.add("mcp.expected-tools", False)
            return "off-origin"

        names = await inspect_mcp(report, self.http, options.expect_tools)
        outcome = self._listing_outcome()
        if evidence.has_connection_card:
            report.add(
                "mcp.connection-card",
                evidence.matches_connection(endpoint, report.handshake.get("protocolVersion")),
            )
        if outcome == "ready" and guide:
            mentioned = (
                re.findall(r"<li><code>([^<\s(]+)", guide.body)
                if "html" in guide.media
                else re.findall(
                    r"(?m)^[ \t]*-[ \t]+([A-Za-z0-9_.-]+)(?:[ \t]+\([^\n)]*\))?:", guide.body
                )
            )
            report.add("guide.tools-match", set(mentioned) <= names.keys())
        if outcome == "ready" and evidence.tool_card is not None:
            report.add("mcp.tool-card-matches", evidence.matches_tools(endpoint, names))
        if options.registry:
            await self._registry(options.registry, endpoint)
        return outcome

    def _listing_outcome(self) -> str:
        statuses = {c.status for c in self.report.checks if c.id == "mcp.tools-list"}
        if statuses & {"pass", "warn"}:
            return "ready"
        if "skip" in statuses:
            return "no-tools"
        if self.http.denied:
            return "unauthorized" if self.http.denied == 401 else "forbidden"
        return "listing-failed" if self.report.handshake else "handshake-failed"

    async def _registry(self, name: str, endpoint: str) -> None:
        remote_url = (
            "https://registry.modelcontextprotocol.io/v0.1/servers/"
            + quote(name, safe="")
            + "/versions/latest"
        )
        try:
            listing = (await self.http.fetch(remote_url, anonymous=True, registry=True)).json()
        except (OSError, TimeoutError, ValueError):
            listing = {}
        reg = listing.get("server", {})
        metadata = listing.get("_meta")
        meta = (
            metadata.get("io.modelcontextprotocol.registry/official")
            if isinstance(metadata, dict)
            else None
        )
        self.report.add(
            "registry.mcp",
            isinstance(reg, dict)
            and isinstance(meta, dict)
            and reg.get("name") == name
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

    def _assess(
        self, outcome: str, endpoint: str, evidence: Endpoint, markdown: str, llms: str
    ) -> None:
        body = "unavailable"
        if self.home.status == 200 and "html" in self.home.media:
            body = _view(" ".join(self.doc.visible), endpoint, evidence.body_link)
        assess(
            self.report,
            outcome,
            signals=evidence.signals if self.home.status == 200 else [],
            html=body,
            markdown=_view(markdown, endpoint, markdown=True)
            if self.options.front_door
            else "skip",
            llms="skip" if "llmsTxt" in self.disabled else _view(llms, endpoint, markdown=True),
            expected=bool(self.options.expect_tools),
        )

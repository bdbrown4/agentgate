"""Resolve advertised MCP endpoints using only evidence already collected by Doctor."""

from __future__ import annotations

from dataclasses import dataclass, field
from itertools import islice
from typing import Any
from urllib.parse import urlsplit

from ._site_document import Document
from ._transport import Page, absolute, origin

_Json = dict[str, Any]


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
    first: tuple[str, object] = ("", [])
    target = absolute(base, preferred) if preferred else ""
    if isinstance(entries, list):
        for item in entries:
            if (
                not isinstance(item, dict)
                or item.get("type", "streamable-http") != "streamable-http"
            ):
                continue
            try:
                address = absolute(base, item.get("url", ""))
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


@dataclass(slots=True)
class Catalog:
    link: str
    address: str = ""
    entries: list[Any] = field(default_factory=list)
    fetched: dict[str, Page] = field(default_factory=dict)
    advertised_profile: bool = False

    def connection(self, base: str, preferred: str) -> tuple[str, str, object]:
        """Prefer the exact declaration, then a same-origin HTTP remote."""
        cards = (
            e
            for e in self.entries[:64]
            if isinstance(e, dict)
            and isinstance(e.get("type"), str)
            and e["type"].partition(";")[0].strip().lower() == "application/mcp-server-card+json"
        )
        card_url = remote = ""
        versions: object = []
        # A local package can precede the HTTP server in a catalog.
        for entry in islice(cards, 8):
            ref = entry.get("url")
            card_base = self.address
            if isinstance(ref, str) and ref:
                card_url = ref
                try:
                    page = self.fetched[absolute(self.address, ref)]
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
        return card_url, remote, versions


@dataclass(frozen=True, slots=True)
class Endpoint:
    url: str
    source: str
    via: str
    conventional: bool
    body_link: bool
    signals: list[str]
    has_connection_card: bool
    invalid_card: bool
    remote: str
    versions: object
    tool_remote: str
    tool_card: _Json | None

    def matches_connection(self, address: str, report_version: str | None) -> bool:
        return (
            bool(self.remote)
            and self.remote == address
            and isinstance(self.versions, list)
            and all(isinstance(v, str) and v.strip() for v in self.versions)
            and (not self.versions or report_version in self.versions)
        )

    def matches_tools(self, address: str, names: dict[str, _Json]) -> bool:
        if self.tool_remote and self.tool_remote != address:
            return False
        entries = self.tool_card.get("tools") if self.tool_card else None
        if not isinstance(entries, list) or len(entries) != len(names):
            return False
        seen: set[str] = set()
        for tool in entries:
            name = tool.get("name") if isinstance(tool, dict) else None
            if not isinstance(name, str) or name not in names or name in seen:
                return False
            seen.add(name)
            for key, context in (
                ("inputSchema", "schema"),
                ("outputSchema", "schema"),
                ("annotations", "data"),
            ):
                listed = names[name]
                if (key in tool) != (key in listed):
                    return False
                if _schema_key(tool.get(key), context) != _schema_key(listed.get(key), context):
                    return False
        return True


def select_endpoint(
    doc: Document,
    base: str,
    catalog: Catalog,
    alias_page: Page,
    tool_page: Page,
) -> Endpoint:
    selected, source = doc.link("mcp", "/mcp")
    preferred = selected if any(link.valid and link.href == selected for link in doc.links) else ""
    declared = any(
        link.rel == "mcp" and link.valid and link.href == preferred for link in doc.links
    )
    card_url, remote, versions = catalog.connection(base, preferred)
    catalog_remote = remote
    # An unreachable advertised card must not be hidden by a conventional alias.
    if not remote and not card_url:
        remote, versions = _remote(page_data(alias_page), alias_page.address, preferred)
    tool_link, tool_source = doc.link("-", "/.well-known/mcp-server-card.json")
    tool_card = page_data(tool_page)
    target = preferred
    if remote and (
        not preferred or (origin(remote) == base and (not declared or origin(preferred) != base))
    ):
        target = remote
    tool_remote, _ = _remote(tool_card, tool_page.address, target)
    endpoint = target or tool_remote
    conventional = not endpoint and not selected
    if conventional:
        endpoint = absolute(doc.address, "mcp")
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
    if catalog_remote and catalog_remote == endpoint and catalog.link:
        signals.append("ai-catalog")
    elif tool_link and tool_remote and tool_remote == endpoint and not catalog_remote:
        signals.append("server-card")
    via = ""
    if catalog_remote:
        via = "ai-catalog"
    elif remote or tool_remote:
        via = tool_source or "conventional-fallback"

    return Endpoint(
        url=endpoint,
        source=source,
        via=via,
        conventional=conventional,
        body_link=body_link,
        signals=signals,
        has_connection_card=bool(card_url or remote),
        invalid_card=bool(not selected and card_url and not remote),
        remote=remote,
        versions=versions,
        tool_remote=tool_remote,
        tool_card=tool_card if tool_card or tool_link else None,
    )


def page_data(page: Page) -> _Json:
    try:
        return page.json()
    except (ValueError, RecursionError):
        return {}


def declared_remotes(data: object, url: str) -> set[str]:
    """A domain-root resolver can use only absolute HTTP transport declarations."""
    remotes = data.get("remotes") if isinstance(data, dict) else None
    addresses: set[str] = set()
    if not isinstance(remotes, list):
        return addresses
    for item in remotes:
        if not isinstance(item, dict) or item.get("type") != "streamable-http":
            continue
        ref = item.get("url")
        try:
            if isinstance(ref, str) and urlsplit(ref).scheme:
                addresses.add(absolute(url, ref))
        except ValueError:
            continue
    return addresses

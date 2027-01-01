"""Server cards, link relations and the browser loader. No caller credentials in public documents."""

from __future__ import annotations

import re
from functools import lru_cache
from importlib.resources import files
from urllib.parse import urljoin, urlsplit

from starlette.responses import JSONResponse, Response

from .guides import guide_markdown, guide_page
from .links import (
    _href,
    markdown_page,
    media,
    prefers_markdown,
)
from .links import agent_head_tags as agent_head_tags
from .links import agent_robots_txt as agent_robots_txt
from .links import merge_vary as merge_vary
from .registry import SERVER_CARD_SCHEMA_URL
from .schema import dumps

CATALOG = "/.well-known/ai-catalog.json"
AGENT = "/.well-known/agent-card.json"
LEGACY = "/.well-known/agent.json"
TOOLS = "/.well-known/mcp-server-card.json"
SERVER = "/mcp/server-card"
ALIAS = "/.well-known/mcp/server-card.json"
CATALOG_TYPE = "application/ai-catalog+json"
AGENT_TYPE = "application/a2a-agent-card+json"
SERVER_TYPE = "application/mcp-server-card+json"
BUILTINS = {CATALOG, AGENT, LEGACY, TOOLS, SERVER, ALIAS, "/health", "/mcp", "/a2a", "/webmcp.js"}


def _safe_url(g, link: str) -> str:
    if not isinstance(link, str) or not link or re.search(r'[\s\x00-\x1f\x7f<>"\\]', link):
        raise ValueError("Invalid discovery link")
    return _href(g, urljoin(g.absolute("/"), link), True)


def mcp_server_card_url(g):
    """Resolve the advertised connection card, including an operator-supplied relative URL."""
    return g.server_card_url


def build_mcp_connection_card(g):
    return build_mcp_server_card(g, connection=True)


def build_agent_card(g, *, modern=False):
    return g.a2a.card(modern)


def build_ai_catalog(g):
    host = urlsplit(g.url).hostname
    entries = []
    for key, name, desc, mime, path in [
        (
            "mcp",
            g.name + " MCP server",
            "Model Context Protocol server (Streamable HTTP) exposing this site's tools.",
            SERVER_TYPE,
            SERVER,
        ),
        (
            "a2a",
            g.name + " A2A agent",
            "Agent-to-Agent endpoint for delegated tasks.",
            AGENT_TYPE,
            AGENT,
        ),
        (
            "llmsTxt",
            "llms.txt",
            "Markdown map of this site for language models.",
            "text/markdown",
            "/llms.txt",
        ),
    ]:
        if g.surfaces[key]:
            suffix = "llms-txt" if key == "llmsTxt" else key
            href = mcp_server_card_url(g) if key == "mcp" else g.absolute(path)
            entries.append(
                {
                    "identifier": f"urn:air:{host}:gateway:{suffix}",
                    "displayName": name,
                    "description": desc,
                    "type": mime,
                    "url": href,
                }
            )
    return {
        "specVersion": g.catalog.get("specVersion", "0.9"),
        "host": {"displayName": g.name, "identifier": host},
        "entries": entries + g.catalog.get("entries", []),
    }


def build_mcp_server_card(g, principal=None, *, connection=False):
    host = urlsplit(g.url).hostname
    name = g._server_name or g.name
    desc = g.description or f"MCP server for {g.name}."
    base = {
        "name": name,
        "description": desc,
        "version": g.info["version"],
        "protocolVersion": "2026-07-28",
        "supportedProtocolVersions": g.versions,
        "capabilities": g.capabilities(),
        "transport": {"type": "streamable-http", "url": g.absolute("/mcp")},
    }
    if connection:
        if (
            not g._server_name
            or len(name) > 200
            or not re.fullmatch(r"[A-Za-z0-9.-]+/[A-Za-z0-9_.-]+", name)
        ):
            slug = re.sub("[^a-z0-9._-]+", "-", name.lower()).strip("-.")[:60] or "mcp"
            base["name"] = ".".join(reversed(host.split("."))) + "/" + slug
        base["description"] = desc.strip()[:100].strip() or "MCP server."
        base["$schema"] = SERVER_CARD_SCHEMA_URL
        base["remotes"] = [{**base["transport"], "supportedProtocolVersions": g.versions}]
    else:
        for kind in ("tools", "resources", "prompts"):
            base[kind] = g.visible(kind, principal)
            if not base[kind]:
                base["capabilities"].pop(kind, None)
    return base


def serialize_json_ld(value):
    return (
        dumps(value)
        .replace("<", "\\u003c")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


@lru_cache(maxsize=1)
def _browser_asset():
    return files(__package__).joinpath("webmcp.js").read_text("utf-8")


@lru_cache(maxsize=1)
def web_mcp_loader() -> str:
    """Browser ES module that exports loadWebMcp and webMcpManager. Serve as text/javascript."""
    return files(__package__).joinpath("webmcp.mjs").read_text("utf-8")


def web_mcp_script(g) -> str:
    tools = []
    for item in g.visible("tools"):
        descriptor = {k: item[k] for k in ("name", "title", "inputSchema") if k in item}
        descriptor["description"] = item.get("description") or item.get("title") or item["name"]
        if g.web_mcp.get("result") == "structured" and "outputSchema" in item:
            descriptor["outputSchema"] = item["outputSchema"]
        if "readOnlyHint" in item.get("annotations", {}):
            descriptor["annotations"] = {"readOnlyHint": item["annotations"]["readOnlyHint"]}
        tools.append(descriptor)
    config = [
        g.path("/mcp"),
        tools,
        {k: g.web_mcp[k] for k in ("result", "credentials") if k in g.web_mcp},
    ]
    return _browser_asset().replace("__AGENTGATE_PUBLIC_CONFIG__", serialize_json_ld(config))


def document(g, path, req, principal):
    accept = ",".join(req.headers.getlist("accept"))
    if g.surfaces["aiCatalog"]:
        if path == CATALOG:
            return JSONResponse(build_ai_catalog(g), media_type=CATALOG_TYPE)
        if g.surfaces["mcp"]:
            if path in (SERVER, ALIAS):
                return JSONResponse(
                    build_mcp_server_card(g, connection=True),
                    media_type=SERVER_TYPE,
                    headers={"cache-control": "public, max-age=300"},
                )
            if path == TOOLS:
                return JSONResponse(
                    build_mcp_server_card(g, principal),
                    media_type=SERVER_TYPE,
                    headers={
                        "cache-control": "private, no-store",
                        "vary": "Authorization, X-API-Key",
                    },
                )
    if g.surfaces["a2a"]:
        if path == "/a2a":
            return JSONResponse(
                {"error": "method_not_allowed", "agentCard": g.absolute(AGENT)},
                405,
                headers={"allow": "POST, OPTIONS"},
            )
        if path in (AGENT, LEGACY):
            as_json = media(accept, "application/json")
            standard = media(accept, AGENT_TYPE)
            use_json = path == LEGACY or (as_json[1] and as_json[0] and as_json[0] >= standard[0])
            return JSONResponse(
                g.a2a.card(path != LEGACY and g.a2a.modern(req)),
                media_type="application/json" if use_json else AGENT_TYPE,
                headers={} if path == LEGACY else {"vary": "Accept, A2A-Version"},
            )
    if path == "/webmcp.js" and g.surfaces["mcp"]:
        return Response(web_mcp_script(g), media_type="text/javascript")
    if path == "/agents" and g.guides.get("agents"):
        if prefers_markdown(accept):
            return markdown_page(guide_markdown(g), tokens=g.guides.get("tokens"))
        return Response(guide_page(g), media_type="text/html", headers={"vary": "Accept"})
    if (
        path == "/agents.md"
        and g.guides.get("agentsMarkdown")
        or path == "/llms.txt"
        and g.surfaces["llmsTxt"]
    ):
        result = markdown_page(
            guide_markdown(g, llms=path == "/llms.txt"), tokens=g.guides.get("tokens")
        )
        del result.headers["vary"]
        return result
    return None

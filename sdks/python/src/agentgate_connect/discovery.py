"""Server cards, link relations and the browser loader. No caller credentials in public documents."""
from __future__ import annotations

from functools import lru_cache
from html import escape
from importlib.resources import files
import re
from urllib.parse import urljoin, urlsplit

from starlette.responses import JSONResponse, Response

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


def media(accept: str, candidate: str):
    score, quality = -1, 0.0
    for part in (accept or "*/*").lower().split(","):
        value, *params = (s.strip() for s in part.split(";"))
        level = 2 if value == candidate else 1 if value == candidate.split("/")[0] + "/*" else 0 if value == "*/*" else -1
        if level <= score:
            continue
        score = level
        try:
            q = float(next((p[2:] for p in params if p.startswith("q=")), "1"))
            quality = q if 0 <= q <= 1 else 0
        except ValueError:
            quality = 0
    return quality, score == 2


def prefers_markdown(accept: str | None):
    return media(accept or "", "text/markdown")[0] > media(accept or "", "text/html")[0]


def merge_vary(*values: str) -> str:
    seen = {}
    for group in values:
        for name in group.split(","):
            if name.strip() == "*":
                return "*"
            if name.strip():
                seen.setdefault(name.lower().strip(), name.strip())
    return ", ".join(seen.values())


def estimate_markdown_tokens(text: str) -> int:
    return (len(text.encode("utf-8")) + 3) // 4


def markdown_page(text: str, *, tokens=False, headers=None, status=200):
    fields = {k.lower(): v for k, v in (headers or {}).items()}
    fields["vary"] = merge_vary(fields.get("vary", ""), "Accept")
    fields["content-type"] = "text/markdown; charset=utf-8"
    if tokens:
        fields["x-markdown-tokens"] = str((tokens if callable(tokens) else estimate_markdown_tokens)(text))
    return Response(text, status, headers=fields)


def _safe_url(g, link: str) -> str:
    target = urljoin(g.absolute("/"), link)
    u = urlsplit(target)
    if u.scheme not in ("http", "https") or not u.hostname or u.username is not None or re.search(r'[\s<>"\\]', link):
        raise ValueError("Invalid discovery link")
    return target


def discovery_links(g, *, absolute=False, markdown_url=None, documentation_url=None):
    links = []
    for enabled, path, rel, mime in (
        (g.surfaces["llmsTxt"], "/llms.txt", "llms-txt", "text/markdown"),
        (g.surfaces["aiCatalog"], CATALOG, "ai-catalog", CATALOG_TYPE),
        (g.surfaces["mcp"], "/mcp", "mcp", ""), (g.surfaces["a2a"], "/a2a", "a2a", ""),
        (g.guides.get("agents"), "/agents", "service-doc", "text/html"),
        (g.guides.get("agentsMarkdown"), "/agents.md", "service-doc", "text/markdown"),
    ):
        if enabled:
            links.append((g.absolute(path) if absolute else g.path(path), rel, mime))
    if documentation_url:
        links.append((_safe_url(g, documentation_url), "service-doc", "text/html"))
    if markdown_url:
        links.append((_safe_url(g, markdown_url), "alternate", "text/markdown"))
    return links


def agent_head_tags(g, **kwargs):
    return "\n".join(f'<link rel="{rel}" href="{escape(href)}"' + (f' type="{mime}"' if mime else "") + ">"
                     for href, rel, mime in discovery_links(g, **kwargs))


def agent_discovery_headers(g, **kwargs):
    return {"link": ", ".join(f'<{href}>; rel="{rel}"' + (f'; type="{mime}"' if mime else "")
                             for href, rel, mime in discovery_links(g, **kwargs))}


def agent_robots_txt(g):
    return f"# Agent discovery\nAgentmap: {g.absolute(CATALOG)}\n"


def build_ai_catalog(g):
    host = urlsplit(g.url).hostname
    entries = []
    for key, name, desc, mime, path in [
        ("mcp", g.name + " MCP server", "Model Context Protocol server (Streamable HTTP) exposing this site's tools.",
         SERVER_TYPE, SERVER),
        ("a2a", g.name + " A2A agent", "Agent-to-Agent endpoint for delegated tasks.", AGENT_TYPE, AGENT),
        ("llmsTxt", "llms.txt", "Markdown map of this site for language models.", "text/markdown", "/llms.txt"),
    ]:
        if g.surfaces[key]:
            suffix = "llms-txt" if key == "llmsTxt" else key
            href = _safe_url(g, g.server_card_url) if key == "mcp" and g.server_card_url else g.absolute(path)
            entries.append({"identifier": f"urn:air:{host}:gateway:{suffix}", "displayName": name,
                            "description": desc, "type": mime, "url": href})
    return {"specVersion": g.catalog.get("specVersion", "0.9"), "host": {"displayName": g.name, "identifier": host},
            "entries": entries + g.catalog.get("entries", [])}


def build_mcp_server_card(g, principal=None, *, connection=False):
    host = urlsplit(g.url).hostname
    name = g.info["name"]
    desc = g.description or f"MCP server for {g.name}."
    base = {"name": name, "description": desc, "version": g.info["version"], "protocolVersion": "2026-07-28",
            "supportedProtocolVersions": g.versions, "capabilities": g.capabilities(),
            "transport": {"type": "streamable-http", "url": g.absolute("/mcp")}}
    if connection:
        if not re.fullmatch(r"[A-Za-z0-9.-]+/[A-Za-z0-9_.-]+", name) or len(name) > 200:
            slug = re.sub("[^a-z0-9._-]+", "-", name.lower()).strip("-") or "server"
            base["name"] = ".".join(reversed(host.split("."))) + "/" + slug
        base["description"] = desc.strip()[:100].strip() or "MCP server."
        base["$schema"] = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
        base["remotes"] = [{**base["transport"], "supportedProtocolVersions": g.versions}]
    else:
        for kind in ("tools", "resources", "prompts"):
            base[kind] = g.visible(kind, principal)
            if not base[kind]:
                base["capabilities"].pop(kind, None)
    return base


def serialize_json_ld(value):
    return dumps(value).replace("<", "\\u003c").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")


@lru_cache(maxsize=1)
def _browser_asset():
    return files(__package__).joinpath("webmcp.js").read_text("utf-8")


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
    config = [g.path("/mcp"), tools, {k: g.web_mcp[k] for k in ("result", "credentials") if k in g.web_mcp}]
    return _browser_asset().replace("__AGENTGATE_PUBLIC_CONFIG__", serialize_json_ld(config))


def _md(text):
    line = " ".join(re.sub(r"[\x00-\x1f\x7f]", " ", text).split())
    return re.sub(r"([\\`*{}\[\]()<>#+!|~])", r"\\\1", line)


def render_agents_markdown(g, *, llms=False):
    rich = not llms or g.guides.get("llmsTxt")
    lines = ["# " + _md(g.name), "", "> " + _md(g.description), "", "## Connect", ""]
    for enabled, label, path in [
        (g.surfaces["mcp"], "MCP server", "/mcp"), (g.surfaces["a2a"], "A2A agent", "/a2a"),
        (g.surfaces["aiCatalog"], "AI Catalog", CATALOG),
        (not rich and g.surfaces["mcp"], "WebMCP script", "/webmcp.js"),
    ]:
        if enabled:
            lines.append(f"- {label}: {g.absolute(path)}")
    if rich and g.surfaces["mcp"]:
        lines += ["", "## Tools", ""]
        for item in g.visible("tools"):
            title = f" ({_md(item['title'])})" if item.get("title") else ""
            lines.append(f"- {_md(item['name'])}{title}: {_md(item.get('description', ''))}")
    if rich and g.guides.get("facts"):
        lines += ["", "## Host facts", ""]
        for fact in g.guides["facts"]:
            lines.append(f"- **{_md(fact['title'])}**: {_md(fact['body'])}")
    if rich:
        lines += ["", "## Links", ""]
        for key, path in [("agents", "/agents"), ("agentsMarkdown", "/agents.md")]:
            if g.guides.get(key):
                lines.append(f"- [{path}]({g.absolute(path)})")
    return "\n".join(lines) + "\n"


def render_agents_page(g):
    items = "".join(f"<li><code>{escape(i['name'])}</code> {escape(i.get('description', ''))}</li>"
                    for i in g.visible("tools")) if g.surfaces["mcp"] else ""
    links = "".join(f'<li><a href="{escape(url)}">{escape(rel)}</a></li>'
                    for url, rel, _ in discovery_links(g, absolute=True))
    facts = "".join(f"<h2>{escape(f['title'])}</h2><p>{escape(f['body'])}</p>" for f in g.guides.get("facts", ()))
    return ('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" '
            'content="width=device-width, initial-scale=1">' + agent_head_tags(g, absolute=True)
            + f"<title>{escape(g.name)} for agents</title></head><body><main><h1>{escape(g.name)}</h1>"
            + f"<p>{escape(g.description)}</p><h2>Connect</h2><ul>{links}</ul>"
            + f"<h2>Tools</h2><ul>{items}</ul>{facts}</main></body></html>")


def document(g, path, req, principal):
    accept = req.headers.get("accept", "")
    if g.surfaces["aiCatalog"]:
        if path == CATALOG:
            return JSONResponse(build_ai_catalog(g), media_type=CATALOG_TYPE)
        if g.surfaces["mcp"]:
            if path in (SERVER, ALIAS):
                return JSONResponse(build_mcp_server_card(g, connection=True), media_type=SERVER_TYPE,
                                    headers={"cache-control": "public, max-age=300"})
            if path == TOOLS:
                return JSONResponse(build_mcp_server_card(g, principal), media_type=SERVER_TYPE,
                                    headers={"cache-control": "private, no-store", "vary": "Authorization, X-API-Key"})
    if g.surfaces["a2a"]:
        if path == "/a2a":
            return JSONResponse({"error": "method_not_allowed", "agentCard": g.absolute(AGENT)}, 405,
                                headers={"allow": "POST, OPTIONS"})
        if path in (AGENT, LEGACY):
            as_json = media(accept, "application/json")
            standard = media(accept, AGENT_TYPE)
            use_json = path == LEGACY or (as_json[1] and as_json[0] and as_json[0] >= standard[0])
            return JSONResponse(g.a2a.card(path != LEGACY and g.a2a.modern(req)),
                                media_type="application/json" if use_json else AGENT_TYPE,
                                headers={"vary": "Accept, A2A-Version"})
    if path == "/webmcp.js" and g.surfaces["mcp"]:
        return Response(web_mcp_script(g), media_type="text/javascript")
    if path == "/agents" and g.guides.get("agents"):
        if prefers_markdown(accept):
            return markdown_page(render_agents_markdown(g), tokens=g.guides.get("tokens"))
        return Response(render_agents_page(g), media_type="text/html", headers={"vary": "Accept"})
    if path == "/agents.md" and g.guides.get("agentsMarkdown") or path == "/llms.txt" and g.surfaces["llmsTxt"]:
        return markdown_page(render_agents_markdown(g, llms=path == "/llms.txt"), tokens=g.guides.get("tokens"))
    return None

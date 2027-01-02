"""Descriptions and static views for an anonymous caller. No tool invocation is needed."""

import re

from .links import escape_html


def clean_metadata(text: str, limit: int = 2048) -> str:
    """Bound imported copy in UTF-16 units to match the wire contract without splitting characters."""
    clipped = text[:limit].encode("utf-16-le", "replace")[: limit * 2].decode("utf-16-le", "ignore")
    return re.sub(
        r"[\s\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]+", " ", clipped
    ).strip()


def _md(text, limit=2048):
    escaped = re.sub(r"([\\`*\[\]<>#|~&!])", r"\\\1", clean_metadata(text, limit))
    return re.sub(r"(^|\W)_(?=\S)|_(?=\W|$)", lambda m: m[0][:-1] + "\\_", escaped, flags=re.ASCII)


def _one(s):
    return " ".join(s.split())


def build_public_description(gateway, *, facts=()):
    g = gateway
    desc = {
        "name": g.name,
        "description": g.description,
        "canonicalUrl": g.url + (g.base_path or "/"),
        "guides": {},
        "tools": [],
        "facts": [],
    }
    for f in [*g.guides.get("facts", ()), *facts]:
        desc["facts"].append({"title": _one(f["title"]), "body": _one(f["body"])})
    if g.surfaces["mcp"]:
        desc["mcp"] = {"endpoint": g.absolute("/mcp"), "transport": "streamable-http"}
        for item in g.visible("tools"):
            tool = {
                "name": item["name"],
                "description": item.get("description", ""),
                "browser": True,
                "requiresApproval": item.get("requiresApproval", False),
            }
            title = item.get("title", item.get("annotations", {}).get("title"))
            if title is not None:
                tool["title"] = title
            desc["tools"].append(tool)
    if g.surfaces["a2a"]:
        desc["a2a"] = {"endpoint": g.absolute("/a2a")}
    if g.surfaces["aiCatalog"]:
        desc["catalog"] = g.absolute("/.well-known/ai-catalog.json")
    for key, path in [
        ("agents", "/agents"),
        ("agentsMarkdown", "/agents.md"),
        ("llmsTxt", "/llms.txt"),
    ]:
        if (g.surfaces if key == "llmsTxt" else g.guides).get(key):
            desc["guides"][key] = g.absolute(path)
    return desc


def _start(d):
    return ["# " + d["name"], ""] + (["> " + d["description"], ""] if d.get("description") else [])


def render_llms_txt(name, description=None, links=()):
    lines = _start({"name": name, "description": description})
    if links:
        lines.extend(["## Links", ""])
        for link in links:
            lines.append(
                f"- [{link['title']}]({link['url']})"
                + (": " + link["note"] if link.get("note") else "")
            )
        lines.append("")
    return "\n".join(lines)


def _notes(item):
    return [
        s
        for s in (
            item.get("description"),
            "browser agents" if item.get("browser") else "",
            "needs approval" if item.get("requiresApproval") else "",
        )
        if s
    ]


def _footer(d):
    return [
        ("Agents page", d["guides"].get("agents")),
        ("Agents guide (Markdown)", d["guides"].get("agentsMarkdown")),
        ("llms.txt", d["guides"].get("llmsTxt")),
        ("AI Catalog", d.get("catalog")),
    ]


def _render(d, llms):
    lines = _start(d)
    if not llms:
        lines.extend(["Canonical URL: " + d["canonicalUrl"], ""])
    connect = []
    if "mcp" in d:
        connect.append(
            f"- MCP server: {d['mcp']['endpoint']} ({d['mcp']['transport']}, Streamable HTTP)"
        )
    if "a2a" in d:
        connect.append("- A2A agent: " + d["a2a"]["endpoint"])
    if "catalog" in d:
        connect.append("- AI Catalog: " + d["catalog"])
    if connect:
        lines.extend(["## Connect", "", *connect, ""])
        if not llms:
            lines.extend(["Agents start at these endpoints; every tool is listed below.", ""])
    lines.extend(["## Tools", ""])
    for item in d["tools"]:
        name = _md(item["name"], 256)
        label = name
        if item.get("title") and item["title"] != item["name"]:
            label += f" ({_md(item['title'], 256)})"
        if notes := _notes(item):
            label += ": " + " - ".join(map(_md, notes))
        if llms:
            target = "(" + d["mcp"]["endpoint"] + ")" if "mcp" in d else ""
            label = f"[{name}]{target}: {label}"
        lines.append("- " + label)
    if not d["tools"]:
        lines.append(
            "No tools are public." + ("" if llms else " Agents can still read this guide.")
        )
    lines.append("")
    if d["facts"]:
        lines.extend(
            ["## Host facts", "", *(f"- **{f['title']}**: {f['body']}" for f in d["facts"]), ""]
        )
    links = [f"- [{label}]({href})" for label, href in _footer(d)[: 2 if llms else 4] if href]
    if links:
        lines.extend(["## Guides" if llms else "## Links", "", *links, ""])
    return "\n".join(lines)


def render_llms_txt_guide(description):
    return _render(description, True)


def render_agents_markdown(description):
    return _render(description, False)


def render_agents_page(description):
    d, e = description, escape_html

    def section(name, body):
        return f"<section>\n<h2>{name}</h2>\n{body}\n</section>\n" if body else ""

    connect = []
    if "mcp" in d:
        connect.append(
            f"<p><strong>MCP server:</strong> <code>{e(d['mcp']['endpoint'])}</code> (Streamable HTTP)</p>"
        )
    if "a2a" in d:
        connect.append(f"<p><strong>A2A agent:</strong> <code>{e(d['a2a']['endpoint'])}</code></p>")
    if "catalog" in d:
        url = e(d["catalog"])
        connect.append(f'<p><strong>AI Catalog:</strong> <a href="{url}">{url}</a></p>')
    connect.append(
        "<p>Agents connect to the endpoints above; the tools below are what an anonymous caller can already discover.</p>"
    )
    entries = []
    for item in d["tools"]:
        label = e(item["name"])
        if item.get("title") and item["title"] != item["name"]:
            label += f' <span class="title">({e(item["title"])})</span>'
        notes = " - ".join(e(_one(s)) for s in _notes(item))
        entries.append(f"<li><code>{label}</code>" + (": " + notes if notes else "") + "</li>")
    tools = (
        "<ul>\n" + "\n".join(entries) + "\n</ul>"
        if entries
        else "<p>No tools are public. Agents can still read this guide.</p>"
    )
    facts = "\n".join(f"<dt>{e(f['title'])}</dt>\n<dd>{e(f['body'])}</dd>" for f in d["facts"])
    links = " · ".join(f'<a href="{e(url)}">{title}</a>' for title, url in _footer(d)[1:] if url)
    name, canonical = e(d["name"]), e(d["canonicalUrl"])
    description = e(d.get("description") or "Agent guide for " + d["name"] + ".")
    return "\n".join(
        [
            """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">""",
            f"<title>Agents · {name}</title>",
            f'<meta name="description" content="{description}">',
            f'<link rel="canonical" href="{canonical}">',
            """<style>
body { font: 16px/1.55 system-ui, sans-serif; max-width: 46rem; margin: 3rem auto; padding: 0 1.25rem; color: #1b1b1f; }
h1 { font-size: 2rem; margin-bottom: 0.25rem; }
h2 { font-size: 1.15rem; margin-top: 2rem; border-bottom: 1px solid #ddd; padding-bottom: 0.25rem; }
code { background: #f3f3f5; padding: 0.1rem 0.3rem; border-radius: 4px; }
.title { color: #555; }
footer { margin-top: 3rem; font-size: 0.9rem; color: #555; }
</style>""",
            "</head>",
            "<body>",
            "<main>",
            f"<h1>{name}</h1>",
            f"<p>{description}</p>" if d.get("description") else "",
            "<p>This guide describes what the site exposes to AI agents.</p>",
            section("Connect", "\n".join(connect)),
            section("Tools", tools),
            section("Host facts", "<dl>\n" + facts + "\n</dl>" if facts else ""),
            "<footer>" + (links or canonical) + "</footer>",
            "</main>",
            "</body>",
            "</html>",
            "",
        ]
    )


def guide_page(g):
    return render_agents_page(build_public_description(g))


def guide_markdown(g, *, llms=False):
    if llms and not g.guides.get("llmsTxt"):
        links = [
            {"title": title, "url": g.absolute(path), "note": note}
            for key, title, path, note in [
                ("mcp", "MCP server", "/mcp", "tools for agents, Streamable HTTP"),
                (
                    "mcp",
                    "WebMCP script",
                    "/webmcp.js",
                    "registers our tools with in-browser agents",
                ),
                ("a2a", "A2A agent", "/a2a", "delegate tasks to our agent"),
                (
                    "aiCatalog",
                    "AI Catalog",
                    "/.well-known/ai-catalog.json",
                    "machine-readable index of everything we expose",
                ),
            ]
            if g.surfaces[key]
        ]
        return render_llms_txt(g.name, g.description, links)
    return _render(build_public_description(g), llms)

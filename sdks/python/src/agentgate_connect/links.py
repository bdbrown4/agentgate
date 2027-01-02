"""Generate equivalent HTTP and HTML links for host pages and preserve unrelated metadata."""

import re
from html import escape
from urllib.parse import quote, urljoin, urlsplit

import idna
from starlette.responses import Response

CATALOG = "/.well-known/ai-catalog.json"
_Q = re.compile(r"(?:0(?:\.[0-9]{0,3})?|\.[0-9]{1,3}|1(?:\.0{0,3})?)")


def escape_html(s):
    return escape(s).replace("&#x27;", "&#39;")


def _split(s, delim, angles=False):
    start = 0
    quoted = bracket = escaped = False
    for i, c in enumerate(s):
        if escaped:
            escaped = False
        elif quoted and c == "\\":
            escaped = True
        elif c == '"' and not bracket:
            quoted = not quoted
        elif angles and not quoted and c in "<>":
            bracket = c == "<"
        elif c == delim and not quoted and not bracket:
            yield s[start:i]
            start = i + 1
    yield s[start:]


def media(accept, candidate):
    score, quality = -1, 0.0
    for part in _split((accept or "*/*").lower(), ","):
        value, *params = (s.strip() for s in _split(part, ";"))
        level = (
            2
            if value == candidate
            else 1
            if value == candidate.split("/")[0] + "/*"
            else 0
            if value == "*/*"
            else -1
        )
        if level < 0 or level < score:
            continue
        score = level
        q = next((s.partition("=")[2].strip() for s in params if re.match(r"^q\s*=", s)), "1")
        quality = float(q) if _Q.fullmatch(q) else 0.0
    return quality, score == 2


def prefers_markdown(accept):
    return media(accept, "text/markdown")[0] > media(accept, "text/html")[0]


def merge_vary(*values):
    seen: dict[str, str] = {}
    for group in values:
        for name in (group or "").split(","):
            name = name.strip()
            if name == "*":
                return "*"
            if name:
                seen.setdefault(name.lower(), name)
    return ", ".join(seen.values())


def estimate_markdown_tokens(text):
    return (len(text.encode("utf-8")) + 3) // 4


def markdown_headers(text, *, tokens=False, headers=None):
    fields = {k.lower(): v for k, v in (headers or {}).items()}
    if hasattr(headers, "getlist"):
        for name in ("vary", "link"):
            if values := headers.getlist(name):
                fields[name] = ", ".join(values)
    fields["vary"] = merge_vary(fields.get("vary", ""), "Accept")
    fields["content-type"] = "text/markdown; charset=utf-8"
    if tokens:
        count = (tokens if callable(tokens) else estimate_markdown_tokens)(text)
        if type(count) is not int or not 0 <= count <= 2**53 - 1:
            raise ValueError("Invalid Markdown token count")
        fields["x-markdown-tokens"] = str(count)
    return fields


def markdown_page(text: str, *, tokens=False, headers=None, status=200, head=False):
    fields = markdown_headers(text, tokens=tokens, headers=headers)
    response = Response(text, status, headers=fields)
    if head:
        response.body = b""
    return response


async def negotiate_markdown(request, render, **options):
    """Return None to let an ASGI host continue to the HTML page."""
    if (
        request.method not in ("GET", "HEAD")
        or not prefers_markdown(",".join(request.headers.getlist("accept")))
        or not render
    ):
        return None
    from .gateway import invoke

    text = await invoke(render, request)
    return None if text is None else markdown_page(text, head=request.method == "HEAD", **options)


def _href(g, value, absolute):
    path = value.startswith("/") and not value.startswith("//")
    if (not path and not re.match(r"^https?://", value, re.IGNORECASE)) or re.search(
        r'[\x00-\x20\x7f<>"\\]', value
    ):
        raise ValueError("Invalid discovery URL")
    if path:
        # Match browser URL resolution for encoded dot segments while
        # preserving valid escapes in ordinary names, queries and fragments.
        href = urlsplit(value)
        value = href._replace(
            path=re.sub(
                r"(?<=/)(?:\.|%2[eE]){1,2}(?=/|$)", lambda m: re.sub("%2[eE]", ".", m[0]), href.path
            )
        ).geturl()
    u = urlsplit(urljoin(g.url, value))
    if path and u.path.startswith("//"):
        raise ValueError("Ambiguous discovery path after resolution")
    if not u.hostname or u.username is not None or u.port == 0 or "%" in u.hostname:
        raise ValueError("Invalid discovery URL")
    host = (
        f"[{u.hostname}]"
        if ":" in u.hostname
        else idna.encode(u.hostname, uts46=True).decode("ascii")
    )
    safe = "/%:@!$&'()*+,;=~"
    u = u._replace(
        netloc=host + (f":{u.port}" if u.port else ""),
        path=quote(u.path, safe=safe),
        query=quote(u.query, safe=safe + "?"),
        fragment=quote(u.fragment, safe=safe + "?"),
    )
    if path and not absolute:
        return u._replace(scheme="", netloc="").geturl()
    return u._replace(path=u.path or "/").geturl()


def discovery_links(g, *, absolute=False, links=None):
    out = {}
    for key, path in [
        ("llmsTxt", "/llms.txt"),
        ("aiCatalog", CATALOG),
        ("agents", "/agents"),
        ("agentsMarkdown", "/agents.md"),
        ("mcp", "/mcp"),
        ("a2a", "/a2a"),
    ]:
        if (g.guides if key in ("agents", "agentsMarkdown") else g.surfaces).get(key):
            if links is not None and key in links:
                out[key] = _href(g, links[key], absolute)
            else:
                out[key] = g.absolute(path) if absolute else g.path(path)
    return out


def link_entries(
    g, *, absolute=False, links=None, markdown_url=None, documentation_url=None, head=False
):
    targets = discovery_links(g, absolute=absolute, links=links)
    page = markdown_url is not None or documentation_url is not None or links is not None
    guide = "service-doc" if page else "alternate"
    entries = []

    def add(key, rel, mime="", title=""):
        if key in targets:
            entry = {"url": targets[key], "rel": rel}
            if mime:
                entry["type"] = mime
            if title:
                entry["title"] = title
            entries.append(entry)

    legacy = head and not page
    if legacy:
        add("aiCatalog", "ai-catalog", "application/ai-catalog+json")
    else:
        add("llmsTxt", "llms-txt", "text/markdown")
    add("agents", guide, "text/html", "Agent guide")
    add("agentsMarkdown", guide, "text/markdown", "Agent guide (Markdown)")
    if legacy:
        add("llmsTxt", "llms-txt", "text/markdown")
    else:
        add("aiCatalog", "ai-catalog", "application/ai-catalog+json")
        add("mcp", "mcp")
        add("a2a", "a2a")
    if documentation_url is not None:
        entries.append(
            {
                "url": _href(g, documentation_url, absolute),
                "rel": "service-doc",
                "type": "text/html",
            }
        )
    if markdown_url is not None:
        entries.append(
            {"url": _href(g, markdown_url, absolute), "rel": "alternate", "type": "text/markdown"}
        )
    return entries


def parse_link_header(value):
    entries = []
    for raw in _split(value or "", ",", True):
        url, end, rest = raw.strip().partition(">")
        if not end or not url.startswith("<"):
            continue
        entry = {"url": url[1:]}
        for field in _split(rest, ";", True):
            key, sep, part = field.partition("=")
            key, part = key.strip().lower(), part.strip()
            if not sep or key not in ("type", "rel", "title") or key in entry:
                continue
            if part.startswith('"'):
                if not part.endswith('"') or len(part) < 2:
                    continue
                part = re.sub(r"\\(.)", r"\1", part[1:-1])
            elif re.search(r"\s", part):
                continue
            if part:
                entry[key] = part
        if "rel" in entry:
            entries.append(entry)
    return entries


def merge_link_header(existing, entries):
    kept = [p.strip() for p in _split(existing or "", ",", True) if p.strip()]
    seen = {(item["rel"].lower(), item["url"]) for item in parse_link_header(existing)}
    for entry in entries:
        key = (entry["rel"].lower(), entry["url"])
        if key in seen:
            continue
        seen.add(key)
        line = "<" + entry["url"] + ">"
        for param in ("rel", "type", "title"):
            if entry.get(param):
                value = entry[param].replace("\\", "\\\\").replace('"', '\\"')
                line += f'; {param}="{value}"'
        if "\n" in line or "\r" in line:
            raise ValueError("Invalid Link header")
        kept.append(line)
    return ", ".join(kept)


def agent_head_tags(g, **kwargs):
    tags = []
    for entry in link_entries(g, head=True, **kwargs):
        attrs = "".join(
            f' {p}="{escape_html(entry[p])}"' for p in ("rel", "type", "title") if p in entry
        )
        tags.append(f'<link{attrs} href="{escape_html(entry["url"])}">')
    return "\n".join(tags)


def agent_discovery_headers(g, *, link="", vary="", **kwargs):
    entries = link_entries(g, **kwargs)
    headers = {}
    if entries or link:
        headers["link"] = merge_link_header(link, entries)
    negotiate = any(v["rel"] == "alternate" and v.get("type") == "text/markdown" for v in entries)
    combined = merge_vary(vary, "Accept" if negotiate else "")
    if combined:
        headers["vary"] = combined
    return headers


def agent_notice(
    g,
    *,
    absolute=False,
    links=None,
    heading="For AI agents",
    class_name="agentgate-notice",
    site_name=None,
):
    urls = discovery_links(g, absolute=absolute, links=links)
    lines = [f'<aside class="{escape_html(class_name)}">']
    if heading:
        name = g.name if site_name is None else site_name
        lines.append(
            f"<p><strong>{escape_html(heading)}:</strong> {escape_html(name)} publishes machine-readable descriptions of its public tools.</p>"
        )
    labels = [
        ("agents", "Agent guide"),
        ("agentsMarkdown", "Agent guide (Markdown)"),
        ("llmsTxt", "llms.txt"),
        ("aiCatalog", "AI Catalog"),
    ]
    rows = [
        f'<li><a href="{escape_html(urls[k])}">{label}</a></li>' for k, label in labels if k in urls
    ]
    if rows:
        lines.extend(["<ul>", *rows, "</ul>"])
    return "\n".join([*lines, "</aside>"])


def catalog_link_tag(g):
    return f'<link rel="ai-catalog" href="{g.path(CATALOG)}">'


def agent_robots_txt(g):
    return f"# Agent discovery\nAgentmap: {g.absolute(CATALOG)}\n"

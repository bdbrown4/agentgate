"""Parse HTML, Link headers and text evidence without making network requests."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from html.parser import HTMLParser
from urllib.parse import urlsplit

from ._protocol import DoctorReport, strict_json
from ._transport import Page, absolute, origin

_COMMENTS = re.compile(r"<!--.*?(?:-->|\Z)", re.DOTALL)


def _varies(page):
    return bool(
        {"accept", "*"} & {v.strip().lower() for v in page.headers.get("vary", "").split(",")}
    )


def _front_links(url, home, head, doc, disabled):
    if (
        home.media != "text/html"
        or head.media != "text/html"
        or head.status != 200
        or not _varies(home)
        or not _varies(head)
    ):
        return False
    areas = {
        "ai-catalog": "aiCatalog",
        "llms-txt": "llmsTxt",
        "service-doc": "guides",
        "mcp": "mcp",
        "a2a": "a2a",
    }

    def records(page, source):
        result = set()
        for link in page.links:
            rel, media = link.rel, link.media
            if (
                link.source != source
                or not link.valid
                or (
                    media != "text/markdown"
                    if rel == "alternate"
                    else rel not in areas or areas[rel] in disabled
                )
            ):
                continue
            result.add((rel, media, link.href))
        return result

    initial = records(doc, "head-metadata")
    if (
        sum(rel == "alternate" for rel, _, _ in initial) != 1
        or initial != records(doc, "http-header")
        or initial != records(Document(head), "http-header")
    ):
        return False
    for rel, path, mime in (
        ("ai-catalog", "/.well-known/ai-catalog.json", "application/ai-catalog+json"),
        ("llms-txt", "/llms.txt", "text/markdown"),
        ("service-doc", "/agents", "text/html"),
        ("service-doc", "/agents.md", "text/markdown"),
        ("mcp", "/mcp", ""),
    ):
        if areas[rel] in disabled:
            continue
        link, _ = doc.link("-" if rel == "service-doc" else rel, path)
        if link:
            try:
                if (rel, mime, absolute(url, link)) not in initial:
                    return False
            except ValueError:
                return False
    return True


def _same_url(base, href, target):
    try:
        return isinstance(href, str) and absolute(base, href) == absolute(base, target)
    except ValueError:
        return False


def _term(value):
    return (
        re.sub(r"^https?://schema\.org/", "", value, flags=re.IGNORECASE)
        if isinstance(value, str)
        else ""
    )


def _type(types, name):
    return any(_term(t) == name for t in (types if isinstance(types, list) else [types]))


def _words(text):
    return " " + " ".join(re.sub(r"([^\w\s])", r" \1 ", text.lower()).split()) + " "


def _split_header(value: str, separator: str):
    """Split a Link field outside URI references and quoted parameters."""
    start, close, escape = 0, "", False
    for i, char in enumerate(value):
        if escape:
            escape = False
        elif close == '"' and char == "\\":
            escape = True
        elif close:
            if char == close:
                close = ""
        elif char in '<"':
            close = ">" if char == "<" else char
        elif char == separator:
            yield value[start:i].strip()
            start = i + 1
    if not close:
        yield value[start:].strip()


def _media(value):
    return value.partition(";")[0].strip().lower()


_VOID = {
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
}
_HIDDEN = re.compile(r"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b", re.IGNORECASE)


@dataclass(frozen=True, slots=True)
class _Link:
    rel: str
    href: str
    source: str
    media: str
    path: str
    foreign: bool
    valid: bool
    hidden: bool


@dataclass(slots=True)
class _Form:
    described: bool
    has_submit: bool = False
    has_parameter: bool = False


class Document(HTMLParser):
    def __init__(self, page: Page):
        super().__init__()
        self.address = page.address
        self.links: list[_Link] = []
        self.visible: list[str] = []
        self.products: list[dict] = []
        self.invalid_json = False
        self.forms = self.complete = self.automatic = 0
        self._form: _Form | None = None
        self._seen: set[str] = set()
        self._skip = 0
        self._hidden = ""
        self._ld = False
        self._templates = 0
        for value in page.headers.get_list("link"):
            for part in _split_header(value, ","):
                fields = _split_header(part, ";")
                target = next(fields, "")
                if not (target.startswith("<") and target.endswith(">") and len(target) > 2):
                    continue
                params: dict[str, str] = {}
                for field in fields:
                    k, sep, v = field.partition("=")
                    if sep:
                        params.setdefault(k.strip().lower(), v.strip().strip('"'))
                self._link(
                    params.get("rel", ""), target[1:-1], "http-header", params.get("type", "")
                )
        self.feed(page.body)
        self.close()

    def _link(self, relations, href, source, media, hidden=False):
        # Resolve each target once, against the document's final URL. Keep a
        # malformed advertisement as local evidence, never as a request URL.
        try:
            href = absolute(self.address, href)
            path = urlsplit(href).path.rstrip("/")
            foreign = origin(href) != origin(self.address)
            valid = True
        except ValueError:
            path = re.split(r"[?#]", href, maxsplit=1)[0].rstrip("/")
            foreign, valid = True, False
        for rel in relations.lower().split() or [""]:
            self.links.append(_Link(rel, href, source, _media(media), path, foreign, valid, hidden))

    def handle_starttag(self, tag, attrs):
        a = {k: v or "" for k, v in attrs}
        if tag == "template":
            self._templates += 1
        hidden = (
            "hidden" in a
            or "inert" in a
            or a.get("aria-hidden", "").lower() == "true"
            or bool(_HIDDEN.search(a.get("style", "")))
        )
        # Discovery can inspect hidden menus and noscript fallbacks. Their
        # links are not evidence that a text-only reader can see the URL.
        if (
            not self._templates
            and self._hidden not in ("script", "style", "title")
            and tag in ("a", "link")
            and a.get("href")
        ):
            self._link(
                a.get("rel", ""),
                a["href"],
                "body-link" if tag == "a" else "head-metadata",
                a.get("type", ""),
                hidden or self._skip > 0,
            )
        if self._skip:
            self._skip += int(tag == self._hidden)
            return
        if tag in ("script", "style", "template", "title", "noscript") or hidden:
            if tag in _VOID:
                return
            self._skip, self._hidden = 1, tag
            self._ld = tag == "script" and _media(a.get("type", "")) == "application/ld+json"
            return
        if tag == "form" and ("toolname" in a or "tooldescription" in a):
            self.forms += 1
            name = a.get("toolname", "").strip()
            self._form = _Form(
                described=bool(
                    name and name not in self._seen and a.get("tooldescription", "").strip()
                )
            )
            self._seen.add(name)
            self.automatic += int("toolautosubmit" in a)
        if (
            self._form is not None
            and "disabled" not in a
            and tag in ("input", "button", "textarea", "select")
        ):
            if (tag == "button" and a.get("type", "submit") == "submit") or (
                tag == "input" and a.get("type") == "submit"
            ):
                self._form.has_submit = True
            elif tag != "button" and a.get("type") not in ("hidden", "image", "reset", "button"):
                self._form.has_parameter = True
                self._form.described &= bool(
                    a.get("name", "").strip() and a.get("toolparamdescription", "").strip()
                )

    def handle_endtag(self, tag):
        if tag == "template" and self._templates:
            self._templates -= 1
        if self._skip:
            if tag == self._hidden:
                self._skip -= 1
                self._ld = False
                if not self._skip:
                    self._hidden = ""
            return
        if tag == "form" and self._form is not None:
            form = self._form
            self.complete += int(form.described and form.has_submit and form.has_parameter)
            self._form = None

    def handle_data(self, data):
        if not self._skip:
            self.visible.append(data)
        if self._ld:
            try:
                queue = [strict_json(data)]
                while queue:
                    item = queue.pop()
                    if isinstance(item, list):
                        queue.extend(item)
                    elif isinstance(item, dict):
                        types = item.get("@type")
                        if _type(types, "Product") or _type(types, "MenuItem"):
                            self.products.append(item)
                        queue.extend(item.values())
            except (ValueError, RecursionError):
                self.invalid_json = True

    def link(self, rel, ending="", media=None):
        best, rank = ("", ""), None
        local = urlsplit(absolute(self.address, "mcp")).path if self.address else "/mcp"
        for link in self.links:
            if media and link.media != media:
                continue
            if not (
                link.rel == rel
                or (ending and link.path.endswith(ending))
                or (
                    ending == "/.well-known/agent-card.json"
                    and link.path.endswith("/.well-known/agent.json")
                )
            ):
                continue
            # The site's own declaration wins over a foreign link. For an
            # endpoint, a rel=mcp signal outranks /mcp, then e.g. /docs/mcp.
            score = (
                not link.valid,
                link.foreign,
                rel == "mcp" and link.rel != rel,
                rel == "mcp" and link.rel != rel and link.path not in ("/mcp", local),
                ("body-link", "head-metadata", "http-header").index(link.source),
            )
            if rank is None or score < rank:
                best, rank = (link.href, link.source), score
        return best

    def storefront(self, report: DoctorReport, markdown: str, broken: bool):
        def offer(o):
            if not isinstance(o, dict) or not _type(o.get("@type"), "Offer"):
                return False
            price = o.get("price")
            if price is None or not (
                type(price) in (float, int)
                or (isinstance(price, str) and re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", price))
            ):
                return False
            try:
                amount = float(price)
                return (
                    math.isfinite(amount)
                    and amount >= 0
                    and re.fullmatch(r"[A-Z]{3}", str(o.get("priceCurrency")))
                    and _term(o.get("availability"))
                    in {
                        "InStock",
                        "OutOfStock",
                        "BackOrder",
                        "Discontinued",
                        "InStoreOnly",
                        "LimitedAvailability",
                        "OnlineOnly",
                        "PreOrder",
                        "PreSale",
                        "SoldOut",
                        "Reserved",
                    }
                )
            except (OverflowError, ValueError):
                return False

        def priced(p):
            values = p.get("offers", [])
            return bool(values) and all(
                offer(o) for o in (values if isinstance(values, list) else [values])
            )

        names = [
            p["name"] for p in self.products if isinstance(p.get("name"), str) and p["name"].strip()
        ]
        sample = list(dict.fromkeys(map(_words, names)))[:25]
        body = " ".join(self.visible).lower()
        report.add(
            "storefront.catalog",
            "fail"
            if self.invalid_json
            else "pass"
            if names and len(names) == len(self.products)
            else "warn",
        )
        report.add(
            "storefront.offers",
            "skip" if not self.products else "pass" if all(map(priced, self.products)) else "warn",
        )
        for label, text in (("text", body), ("markdown", markdown)):
            words = _words(text)
            state = "skip" if not sample else "pass" if all(n in words for n in sample) else "warn"
            report.add("storefront." + label, "fail" if label == "markdown" and broken else state)
        report.add(
            "storefront.checkout",
            "pass"
            if re.search(
                r"\b(?:before (?:you )?check ?out|check ?out (?:requires?|requirements|prerequisites)|to check out|before (?:you )?(?:place|placing) (?:an |your )?order)\b.{0,240}\b(?:cart|account|sign in|log in|stock|e-?mail|address|payment|pickup|delivery|shipping|confirm|review|minimum)\b",
                " ".join(body.split()),
                re.ASCII,
            )
            else "warn",
        )
        report.add(
            "storefront.webmcp",
            "pass" if self.forms and self.forms == self.complete and not self.automatic else "warn",
        )


def _view(body: str, endpoint: str, linked=False, *, markdown=False):
    if not body:
        return "unavailable"
    if not endpoint:
        return "none"
    parsed = urlsplit(endpoint)
    path = parsed.path + ("?" + parsed.query if parsed.query else "")
    if markdown:
        body = _COMMENTS.sub(" ", body)

        # Keep link labels. Destinations and reference definitions may disappear
        # when a client converts Markdown to plain text.
        def label(text, destination):
            nonlocal linked
            link = destination.strip().split(maxsplit=1)
            if link:
                linked |= link[0].strip("<>") in (endpoint, path)
            return " " + text + " "

        body = re.sub(
            r"(?m)^ {0,3}\[[^\[\]\r\n]+\]:[ \t]*<?([^\s<>]+)>?[^\r\n]*",
            lambda m: label("", m[1]),
            body,
        )
        body = re.sub(r"!?\[([^\[\]\r\n]*)\]\(([^()\r\n]*)\)", lambda m: label(m[1], m[2]), body)
    relative = False
    for token in re.finditer(r"""[^\s"'`*()<>{}\[\]]+""", body):
        value = token[0]
        bare = value[:-1] if value[-1] in ".,;!" else value
        if endpoint in (value, bare):
            return "url"
        relative |= len(path) > 1 and path in (value, bare)
    return "path" if relative else "link" if linked else "none"


_DOCUMENT_TYPES = {
    "guides.agents": "text/html",
    "guides.agents-md": "text/markdown",
    "llms-txt": "text/markdown",
    "ai-catalog": "application/ai-catalog+json",
    "mcp.tool-card": "application/mcp-server-card+json",
    "mcp.connection-card": "application/mcp-server-card+json",
    "a2a.agent-card": "application/a2a-agent-card+json",
}


def _valid_document(page, label):
    if page.status != 200 or not page.body.strip() or page.media != _DOCUMENT_TYPES[label]:
        return False
    if page.media == "text/html":
        text = " ".join(Document(page).visible).strip()
        return bool(text) and not re.match(
            r"(40[134]|5\d\d|access denied|forbidden|not found|internal server error)\b",
            text,
            re.IGNORECASE,
        )
    if page.media == "text/markdown":
        body = _COMMENTS.sub(" ", page.body).strip()
        return bool(body) and not re.match(
            r"(?:<!doctype\s+html|<(?:html|head|title|body|form)\b)", body, re.IGNORECASE
        )
    try:
        data = page.json()
    except (ValueError, RecursionError):
        return False
    if label == "ai-catalog":
        return isinstance(data.get("entries"), list) and bool(data["entries"])
    if label == "mcp.tool-card":
        return isinstance(data.get("tools"), list)
    if label == "a2a.agent-card":
        return bool(data.get("name")) and isinstance(data.get("skills"), list)
    remotes = data.get("remotes")
    return any(
        isinstance(e, dict) and isinstance(e.get("url"), str) and e["url"].strip()
        for e in [*(remotes if isinstance(remotes, list) else []), data.get("transport")]
    )

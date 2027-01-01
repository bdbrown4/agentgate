"""Bounded, opt-in counters and an anonymous document-only CORS handler."""

import asyncio
import inspect
from threading import Lock
from time import time_ns
from types import MappingProxyType
from urllib.parse import urlsplit

from starlette.requests import Request
from starlette.responses import Response

from .gateway import invoke
from .links import merge_vary
from .storefront import content_signal

DOCUMENT_PATHS = MappingProxyType(
    {
        "llms": "/llms.txt",
        "agents-md": "/agents.md",
        "agents": "/agents",
        "catalog": "/.well-known/ai-catalog.json",
        "a2a-card": "/.well-known/agent-card.json",
        "a2a-alias": "/.well-known/agent.json",
        "mcp-tool-card": "/.well-known/mcp-server-card.json",
        "mcp-connection-card": "/mcp/server-card",
        "mcp-connection-alias": "/.well-known/mcp/server-card.json",
        "webmcp-script": "/webmcp.js",
    }
)

_UCP_ROUTES = {
    "/.well-known/ucp": "ucp-profile",
    "/ucp/mcp": "ucp-mcp",
    "/ucp/catalog/search": "ucp-search",
    "/ucp/catalog/lookup": "ucp-lookup",
    "/ucp/catalog/product": "ucp-product",
}
_HOUR = 3_600_000


def _path(r):
    raw = r.scope.get("raw_path")
    return raw.decode("latin-1") if raw else r.scope["path"]


class _HourlyCounter:
    def __init__(self, hours, on_count):
        if type(hours) is not int or not 1 <= hours <= 24:
            raise ValueError("hours must be 1 through 24")
        self._hours, self._sink = hours, on_count
        self._buckets = {}
        self._lock = Lock()
        self._tasks = set()

    def _prune(self):
        now = time_ns() // 1_000_000 // _HOUR * _HOUR
        for k in list(self._buckets):
            if not now - self._hours * _HOUR < k <= now:
                del self._buckets[k]
        return now

    def _publish(self, delta):
        if self._sink is not None:
            try:
                value = self._sink(MappingProxyType(delta))
                if inspect.isawaitable(value):
                    try:
                        future = asyncio.get_running_loop().create_task(self._deliver(value))
                    except RuntimeError:
                        if inspect.iscoroutine(value):
                            value.close()
                    else:
                        self._tasks.add(future)
                        future.add_done_callback(self._tasks.discard)
            except (Exception, asyncio.CancelledError):
                pass  # optional sinks cannot fail the request

    @staticmethod
    async def _deliver(value):
        try:
            await value
        except (Exception, asyncio.CancelledError):
            pass

    def snapshot(self):
        with self._lock:
            self._prune()
            return [row.copy() for bucket in self._buckets.values() for row in bucket.values()]


class AgentCounter(_HourlyCounter):
    """Instance-local hourly totals. Record the original request when a host rewrites a public path."""

    def __init__(self, *, base_path="", domain_root=False, hours=24, on_count=None):
        super().__init__(hours, on_count)
        prefix = "/" + base_path.strip("/") if base_path.strip("/") else ""
        routes = {**DOCUMENT_PATHS, "mcp": "/mcp", "a2a": "/a2a"}
        self._paths = {prefix + path: key for key, path in routes.items()}
        self._paths.update(_UCP_ROUTES)
        if domain_root:
            self._paths["/"] = "homepage"
            if prefix:
                for key in ("catalog", "mcp-connection-alias", "mcp-tool-card"):
                    self._paths[DOCUMENT_PATHS[key]] = "root-" + key
        self._root = domain_root
        self._marker = object()

    def record(
        self, request: Request, status: int, *, markdown=False, original: Request | None = None
    ):
        incoming = original if self._root and original is not None else request
        method = incoming.method
        if method not in ("GET", "HEAD", "POST"):
            return
        surface = (
            "markdown"
            if markdown
            else self._paths.get(_path(incoming)) or self._paths.get(_path(request))
        )
        if not surface or (
            method == "POST"
            and surface not in ("mcp", "a2a")
            and (not surface.startswith("ucp-") or surface == "ucp-profile")
        ):
            return
        outcome = "served" if 200 <= status < 400 else "error"
        with self._lock:
            # A marker lives for the request lifetime. No URL, IP, request or ID is stored on the counter.
            seen = [
                r.scope.setdefault("agentgate.counted", set())
                for r in (request, original)
                if r is not None
            ]
            if any(self._marker in s for s in seen):
                return
            for s in seen:
                s.add(self._marker)
            hour = self._prune()
            bucket = self._buckets.setdefault(hour, {})
            key = (surface, method, outcome)
            delta = {
                "hour": hour,
                "surface": surface,
                "method": method,
                "outcome": outcome,
                "count": 1,
            }
            bucket[key] = dict(delta, count=bucket.get(key, {}).get("count", 0) + 1)
        self._publish(delta)


class McpAnalytics(_HourlyCounter):
    """Pass to AgentGateway(mcp_analytics=...). Only fixed-label operation totals leave the counter."""

    def __init__(self, *, hours=24, classify=None, on_count=None):
        super().__init__(hours, on_count)
        self._classify = classify

    def _observe(self, request, body, modern, outcome):
        rid = body.get("id")
        if not (
            type(rid) is str
            or (type(rid) in (int, float) and abs(rid) <= 2**53 - 1 and int(rid) == rid)
        ):
            return
        method = body.get("method")
        if body.get("jsonrpc") != "2.0" or method not in (
            "initialize",
            "server/discover",
            "tools/list",
            "tools/call",
        ):
            return
        source = "unattributed"
        if self._classify:
            try:
                hint = self._classify(request)
                if type(hint) is str and hint in ("monitor", "test", "referral"):
                    source = hint
                elif inspect.iscoroutine(hint):
                    hint.close()
            except (Exception, asyncio.CancelledError):
                pass
        protocol = "modern" if modern else "legacy"
        with self._lock:
            hour = self._prune()
            bucket = self._buckets.setdefault(hour, {})
            key = (method, protocol, source, outcome)
            delta = {
                "hour": hour,
                "method": method,
                "protocol": protocol,
                "source": source,
                "outcome": outcome,
                "count": 1,
            }
            bucket[key] = dict(delta, count=bucket.get(key, {}).get("count", 0) + 1)
        self._publish(delta)


def document_enabled(g, path):
    if path in ("/agents", "/agents.md"):
        return bool(g.guides.get("agents" if path == "/agents" else "agentsMarkdown"))
    if path == "/llms.txt":
        return g.surfaces["llmsTxt"]
    if path == DOCUMENT_PATHS["catalog"]:
        return g.surfaces["aiCatalog"]
    if path in (DOCUMENT_PATHS["a2a-card"], DOCUMENT_PATHS["a2a-alias"]):
        return g.surfaces["a2a"]
    if path == "/webmcp.js":
        return g.surfaces["mcp"]
    return bool(
        path
        in (
            DOCUMENT_PATHS["mcp-tool-card"],
            DOCUMENT_PATHS["mcp-connection-card"],
            DOCUMENT_PATHS["mcp-connection-alias"],
        )
        and g.surfaces["mcp"]
        and g.surfaces["aiCatalog"]
    )


def public_document_handler(gateway, *, documents, origins, signals=None, render=None):
    """Return a Request -> Response | None coroutine. None means the host should use its normal policy."""
    paths = {}
    for key in documents:
        if key not in DOCUMENT_PATHS or key == "mcp-tool-card":
            raise ValueError("Expected an anonymous public document")
        path = gateway.path(DOCUMENT_PATHS[key])
        if gateway.is_document(path):
            paths[path] = key
    origins = frozenset(origins)
    any_origin = "*" in origins
    signal = content_signal(signals or {})
    site = urlsplit(gateway.url)
    methods = "GET, HEAD, OPTIONS"

    def deny():
        return Response(status_code=403, headers={"cache-control": "no-store", "vary": "Origin"})

    async def handle(request: Request):
        path = _path(request)
        key = paths.get(path)
        if request.method not in ("GET", "HEAD", "OPTIONS") or not key:
            return None
        origin = request.headers.get("origin")
        if len(request.headers.getlist("origin")) > 1 or (
            origin and not any_origin and origin not in origins
        ):
            return deny()
        allowed = ("accept", "a2a-version") if key == "a2a-card" else ("accept",)
        if request.method == "OPTIONS":
            requested = ",".join(request.headers.getlist("access-control-request-method"))
            fields = ",".join(request.headers.getlist("access-control-request-headers"))
            if (requested and requested not in ("GET", "HEAD")) or any(
                v.strip() and v.strip().lower() not in allowed for v in fields.split(",")
            ):
                return deny()
            result = Response(
                status_code=204,
                headers={
                    "allow": methods,
                    "access-control-allow-methods": methods,
                    "access-control-allow-headers": ", ".join(allowed),
                    "cache-control": "no-store",
                    "vary": "Access-Control-Request-Method, Access-Control-Request-Headers",
                },
            )
        else:
            from .rate_limit import RateLimiter

            client = request.scope.get("client") if render is None else None
            if render is None and isinstance(gateway.rate_limit, RateLimiter):
                ip = gateway.rate_limit.client_address(request)
                client = (ip, 0) if ip else None
            clean = Request(
                {
                    "type": "http",
                    "http_version": "1.1",
                    "method": "GET",
                    "scheme": site.scheme,
                    "path": path,
                    "raw_path": path.encode(),
                    "query_string": b"",
                    "server": (site.hostname, site.port or (443 if site.scheme == "https" else 80)),
                    "client": client,
                    "headers": [
                        (k.encode(), request.headers[k].encode("latin-1"))
                        for k in allowed
                        if request.headers.get(k)
                    ],
                }
            )
            result = await invoke(render or gateway.handle, clean)
            vary = ",".join(result.headers.getlist("vary"))
            if any(
                k in result.headers
                for k in ("set-cookie", "www-authenticate", "access-control-allow-credentials")
            ) or {f.strip().lower() for f in vary.split(",")} & {
                "authorization",
                "x-api-key",
                "cookie",
            }:
                return deny()
            if request.method == "HEAD":
                head = Response(status_code=result.status_code, background=result.background)
                head.raw_headers = list(result.raw_headers)
                result = head
            else:
                from copy import copy

                result = copy(result)
                result.raw_headers = list(result.raw_headers)
                vars(result).pop("_headers", None)
            if key == "a2a-card":
                result.headers["vary"] = merge_vary(vary, "Accept", "A2A-Version")
        h = result.headers
        if signal:
            h.setdefault("content-signal", signal)
        for k in ("access-control-allow-private-network", "access-control-allow-origin"):
            if k in h:
                del h[k]
        if any_origin:
            h["access-control-allow-origin"] = "*"
        elif origin:
            h["access-control-allow-origin"] = origin
        if not any_origin:
            h["vary"] = merge_vary(*h.getlist("vary"), "Origin")
        h["access-control-expose-headers"] = merge_vary(
            *h.getlist("access-control-expose-headers"),
            "Content-Signal",
            "Link",
            "X-Markdown-Tokens",
        )
        return result

    return handle

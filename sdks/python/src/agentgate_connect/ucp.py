"""Version-pinned UCP shopping gateway. ASGI entry point independent of the normal MCP server."""

from __future__ import annotations

import asyncio
import re
from copy import deepcopy
from urllib.parse import urlsplit

from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from ._protocol import strict_json
from ._ucp import _dated, _secure
from ._ucp_catalog import CONTRACT, UCP_VERSION, UcpError, run_catalog
from ._ucp_commerce import UcpCommerce, UcpRequest, prepare, run_commerce
from .gateway import AgentGateway, _origin
from .schema import validate_json_schema

__all__ = [
    "UCP_VERSION",
    "UcpCommerce",
    "UcpError",
    "UcpGateway",
    "UcpRequest",
    "create_ucp_gateway",
    "ucp_catalog_platform",
]

_NS = "dev.ucp.shopping"
_UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
_MEDIA = re.compile(r'application/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?', re.IGNORECASE)
_ID = re.compile(r"[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,255}")
_LIMIT = 256 * 1024


def _profile(caps, site="", handlers=None):
    profile = deepcopy(CONTRACT["profile"])
    profile["capabilities"] = {
        _NS + "." + cap: profile["capabilities"][_NS + "." + cap] for cap in caps
    }
    if site:
        for service in profile["services"][_NS]:
            service["endpoint"] = site + ("/ucp/mcp" if service["transport"] == "mcp" else "/ucp")
    profile["payment_handlers"] = deepcopy(handlers or {})
    return {"ucp": profile}


def ucp_catalog_platform() -> dict:
    """Create a fresh platform snapshot supporting catalog lookup and search."""
    return _profile(["catalog.search", "catalog.lookup"])


def _require(ok):
    if not ok:
        raise ValueError("Invalid UCP site, platform, handler or resource configuration")


def _site(site):
    origin = _origin(site)
    _require(
        origin
        and site in (origin, origin + "/")
        and (
            site.startswith("https://")
            or urlsplit(site).hostname in ("localhost", "127.0.0.1", "::1")
        )
    )
    return origin


def _pins(platforms, site):
    _require(isinstance(platforms, dict) and platforms)
    results = {}
    for url, doc in platforms.items():
        origin = _site(url.removesuffix("/.well-known/ucp"))
        _require(
            (site.startswith("http:") or origin.startswith("https:"))
            and url == origin + "/.well-known/ucp"
        )
        _require(
            isinstance(doc, dict)
            and isinstance(data := doc.get("ucp"), dict)
            and isinstance(data.get("version"), str)
            and all(
                isinstance(data.get(k), dict)
                for k in ("capabilities", "services", "payment_handlers")
            )
        )
        results[url] = deepcopy(data)
    return results


def _handler_id(value):
    return (
        isinstance(value, str)
        and 0 < len(value.encode("utf-16-le")) <= 512
        and not re.search(r"[\s\x00-\x1f\x7f]", value)
    )


def _handlers(input_handlers):
    seen = set()
    result: dict[str, list[dict]] = {}
    for name, values in input_handlers.items():
        _require(
            re.fullmatch(r"[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+", name)
            and isinstance(values, (list, tuple))
            and values
        )
        result[name] = []
        for item in values:
            _require(
                isinstance(item, dict)
                and _handler_id(item.get("id"))
                and item["id"] not in seen
                and _dated(item.get("version"))
                and all(
                    _secure(item.get(k), name) and not re.search("[?#]", item[k])
                    for k in ("schema", "spec")
                )
            )
            seen.add(item["id"])
            result[name].append({k: item[k] for k in ("id", "version", "schema", "spec")})
    return result


def _negotiate(pin, handlers, transport, resource):
    if pin is None:
        raise UcpError(403, "platform_unsupported", "Unrecognized UCP platform")
    if pin["version"] != UCP_VERSION:
        raise UcpError(400, "version_unsupported", "Unsupported UCP version")

    def supports(key, ns):
        items = pin[key].get(ns)
        return isinstance(items, list) and any(
            isinstance(v, dict)
            and v.get("version") == UCP_VERSION
            and (key != "services" or v.get("transport") == transport)
            and _secure(v.get("schema"), ns)
            and _secure(v.get("spec"))
            for v in items
        )

    cap = _NS + "." + resource
    if not supports("services", _NS) or not supports("capabilities", cap):
        raise UcpError(400, "capabilities_incompatible", "No matching UCP binding or capability")
    envelope = {
        "version": UCP_VERSION,
        "status": "success",
        "capabilities": {cap: [{"version": UCP_VERSION}]},
    }
    if resource == "checkout":
        matches = envelope["payment_handlers"] = {}
        for name, choices in handlers.items():
            peers = pin["payment_handlers"].get(name)
            if isinstance(peers, list):
                for item in choices:
                    if any(
                        isinstance(p, dict)
                        and _handler_id(p.get("id"))
                        and all(p.get(k) == item[k] for k in ("version", "schema", "spec"))
                        for p in peers
                    ):
                        matches.setdefault(name, []).append(deepcopy(item))
    return envelope


def _bad():
    raise UcpError(400, "invalid_request", "Invalid UCP request")


def _platform(header):
    match = re.fullmatch(r'profile="([^"\\\s]+)"', header)
    return match[1] if match else None


def _failure(exc):
    e = exc if isinstance(exc, UcpError) else UcpError(500, "internal_error", "Internal error")
    data = {
        "ucp": {"version": UCP_VERSION, "status": "error"},
        "messages": [
            {"type": "error", "code": e.code, "severity": "unrecoverable", "content": e.message}
        ],
    }
    return e, data


async def _bytes(req, json_body):
    h = req.headers
    if (json_body and not _MEDIA.fullmatch(h.get("content-type", ""))) or h.get(
        "content-encoding", "identity"
    ).lower() != "identity":
        raise UcpError(415, "invalid_request", "Expected uncompressed UTF-8 application/json")
    declared = h.get("content-length")
    large = UcpError(413, "request_too_large", "UCP body exceeds 256 KiB")
    if declared is not None:
        if not re.fullmatch("[0-9]+", declared):
            _bad()
        size = declared.lstrip("0") or "0"
        if len(size) > 6 or int(size) > _LIMIT:
            raise large
        declared = int(size)
    data = bytearray()
    try:
        async with asyncio.timeout(10):
            async for chunk in req.stream():
                if not chunk:
                    continue
                if not json_body:
                    _bad()
                if len(data) + len(chunk) > _LIMIT:
                    raise large
                if declared is not None and len(data) + len(chunk) > declared:
                    _bad()
                data.extend(chunk)
    except TimeoutError:
        raise UcpError(408, "request_timeout", "UCP body read timed out") from None
    except UcpError:
        raise
    except Exception:
        _bad()
    if declared is not None and len(data) != declared:
        _bad()
    if not json_body:
        return b"", {}
    try:
        obj = strict_json(bytes(data))
        if not isinstance(obj, dict):
            _bad()
    except (ValueError, RecursionError):
        _bad()
    return bytes(data), obj


def _reply(obj, status=200, allow=None):
    h = {"cache-control": "private, no-store"}
    if allow:
        h["allow"] = allow
    return JSONResponse(obj, status, headers=h)


def _schema(op):
    props: dict[str, dict] = {
        "meta": {
            "type": "object",
            "required": ["ucp-agent"] + (["idempotency-key"] if op["mutation"] else []),
            "properties": {
                "ucp-agent": {
                    "type": "object",
                    "properties": {"profile": {"type": "string"}},
                    "required": ["profile"],
                },
                "idempotency-key": {"type": "string", "format": "uuid"},
            },
        }
    }
    if "body" in op:
        props[op["body"]] = op["schema"]
    if "{id}" in op["path"]:
        props["id"] = {"type": "string", "minLength": 1, "maxLength": 256}
    return {
        "type": "object",
        "properties": props,
        "required": list(props),
        "additionalProperties": False,
    }


class UcpGateway:
    """Mount /.well-known/ucp and /ucp/* at the origin root. Never forward caller-supplied URLs."""

    def __init__(
        self,
        *,
        site: str,
        platforms: dict,
        catalog=None,
        commerce: UcpCommerce | None = None,
        payment_handlers: dict | None = None,
        mcp_auth: dict | None = None,
    ):
        self.site = _site(site)
        self._pins = _pins(platforms, self.site)
        _require(payment_handlers is None or (commerce and commerce.checkout is not None))
        self._handlers = _handlers(payment_handlers or {})
        self._catalog = catalog
        self._commerce = commerce
        self._callbacks: dict = {}
        self._handoff = False
        if commerce:
            self._callbacks, self._handoff = prepare(commerce)
        _require(catalog is None or callable(catalog))
        _require(set(mcp_auth or {}) <= {"verify", "keys", "authenticators", "required"})
        self._mcp = AgentGateway(
            name="UCP shopping",
            url=self.site,
            base_path="/ucp",
            surfaces={"aiCatalog": False, "a2a": False, "llmsTxt": False},
            instructions=f"Use the pinned UCP version {UCP_VERSION}. See {self.site}/.well-known/ucp.",
            validator=lambda schema, v: (
                "Invalid UCP arguments" if validate_json_schema(schema, v) else None
            ),
            **(mcp_auth or {}),
        )
        self._routes = []
        for op in deepcopy(CONTRACT["operations"]):
            if not (
                op["name"] in self._callbacks
                or (catalog and op["capability"].startswith("catalog."))
            ):
                continue
            if op["name"] == "create_checkout" and commerce is not None and commerce.cart is None:
                op["schema"] = CONTRACT["noCart"]
            self._register(op)
            self._routes.append((re.compile("/ucp" + op["path"].replace("{id}", "([^/]+)")), op))
        _require(self._routes)
        self._document = _profile(
            (op["capability"] for _, op in self._routes), self.site, self._handlers
        )

    def _register(self, op):
        name = op["name"]
        mutation = op["mutation"]

        @self._mcp.tool(
            name,
            public=True,
            input_schema=_schema(op),
            description="UCP shopping: "
            + name.replace("_", " ")
            + ". Supply the platform profile in meta.",
            annotations={
                "readOnlyHint": not mutation,
                "destructiveHint": mutation,
                "idempotentHint": not mutation,
                "openWorldHint": True,
            },
        )
        async def handler(args, ctx):
            try:
                meta = args["meta"]
                platform = meta["ucp-agent"]["profile"]
                key = meta.get("idempotency-key")
                req = ctx.request
                h = req.headers
                if ("ucp-agent" in h and _platform(h["ucp-agent"]) != platform) or (
                    "idempotency-key" in h and h["idempotency-key"] != key
                ):
                    _bad()
                env = _negotiate(self._pins.get(platform), self._handlers, "mcp", op["capability"])
                return await self._execute(
                    op,
                    env,
                    req,
                    "mcp",
                    platform,
                    key,
                    args.get("id"),
                    await req.body(),
                    args[op["body"]] if "body" in op else {},
                )
            except Exception as exc:
                e, data = _failure(exc)
                if e.status == 200:
                    return data
                return {
                    "content": [],
                    "error": {
                        "code": -32603 if e.status >= 500 else -32602,
                        "message": e.message,
                        "data": data,
                    },
                }

    async def _execute(self, op, env, req, transport, platform, key, ident, raw, body):
        allowed = {h["id"] for group in env.get("payment_handlers", {}).values() for h in group}
        if op["capability"] == "checkout" and isinstance(body.get("payment"), dict):
            items = body["payment"].get("instruments")
            if isinstance(items, list) and any(
                not isinstance(i, dict)
                or not isinstance(i.get("handler_id"), str)
                or i["handler_id"] not in allowed
                for i in items
            ):
                raise UcpError(400, "payment_handler_unsupported", "No matching payment handler")
        if (
            op["mutation"]
            and not _UUID.fullmatch(key or "")
            or "{id}" in op["path"]
            and not _ID.fullmatch(ident or "")
        ):
            _bad()
        if op["capability"].startswith("catalog."):
            data = await run_catalog(self._catalog, op, body)
        else:
            headers = {
                name: ("; " if name == "cookie" else ", ").join(req.headers.getlist(name))
                for name in set(req.headers)
            }
            request = UcpRequest(
                op["name"],
                platform,
                transport,
                req.method,
                str(req.url),
                headers,
                raw,
                body,
                ident,
                key,
            )
            data = await run_commerce(
                self._commerce, self._callbacks, self._handoff, op, request, allowed, self._mcp
            )
        return dict(data, ucp=env)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self._mcp(scope, receive, send)
        response = await self.handle(Request(scope, receive))
        await response(scope, receive, send)

    async def handle(self, request: Request) -> Response:
        try:
            return await self._handle(request)
        except Exception as exc:
            e, data = _failure(exc)
            return _reply(data, e.status)

    async def _handle(self, req):
        h = req.headers
        if (
            req.url.scheme + "://" + req.url.netloc.lower() != self.site
            or len(h.getlist("host")) > 1
            or h.get("host", req.url.netloc).lower() != urlsplit(self.site).netloc
        ):
            return _reply({"error": "forbidden"}, 403)
        path = (req.scope.get("raw_path") or req.url.path.encode()).decode("latin1")
        if path == "/.well-known/ucp":
            if req.method not in ("GET", "HEAD"):
                return _reply({"error": "method_not_allowed"}, 405, "GET, HEAD")
            headers = {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "public, max-age=300",
                "access-control-allow-origin": "*",
                "x-content-type-options": "nosniff",
            }
            return (
                Response(headers=headers)
                if req.method == "HEAD"
                else JSONResponse(self._document, headers=headers)
            )
        if (
            "authorization" in h
            and "x-api-key" in h
            or any(
                len(h.getlist(k)) > 1
                for k in (
                    "authorization",
                    "x-api-key",
                    "origin",
                    "content-type",
                    "content-length",
                    "content-encoding",
                    "request-id",
                    "signature",
                    "ucp-agent",
                    "idempotency-key",
                )
            )
        ):
            _bad()
        if h.get("origin", self.site) != self.site:
            return _reply({"error": "forbidden"}, 403)
        if path == "/ucp/mcp":
            if req.method == "OPTIONS":
                return await self._mcp.handle(req)
            if req.method != "POST":
                return _reply({"error": "method_not_allowed"}, 405, "POST, OPTIONS")
            data, body = await _bytes(req, True)
            rid = body.get("id")
            if body.get("method") == "tools/call" and not (
                isinstance(rid, str)
                or type(rid) in (int, float)
                and abs(rid) < 2**53
                and int(rid) == rid
            ):
                _bad()
            sent = False

            async def replay():
                nonlocal sent
                if sent:
                    return await req.receive()
                sent = True
                return {"type": "http.request", "body": data}

            response = await self._mcp.handle(Request(req.scope, replay))
            if session := response.headers.get("mcp-session-id"):
                self._mcp.mcp.close(session)
                del response.headers["mcp-session-id"]
            response.headers["cache-control"] = "private, no-store"
            return response
        matches = [(m, op) for pattern, op in self._routes if (m := pattern.fullmatch(path))]
        if not matches:
            return _reply({"error": "not_found"}, 404)
        selected = next((route for route in matches if route[1]["method"] == req.method), None)
        if selected is None:
            return _reply(
                {"error": "method_not_allowed"}, 405, ", ".join(op["method"] for _, op in matches)
            )
        match, op = selected
        platform = _platform(h.get("ucp-agent", ""))
        if not platform or not _UUID.fullmatch(h.get("request-id", "")):
            _bad()
        env = _negotiate(self._pins.get(platform), self._handlers, "rest", op["capability"])
        key = h.get("idempotency-key")
        if op["mutation"] and not _UUID.fullmatch(key or ""):
            _bad()
        raw, body = await _bytes(req, "body" in op)
        value = await self._execute(
            op, env, req, "rest", platform, key, match[1] if match.groups() else None, raw, body
        )
        return _reply(value, 201 if op["name"].startswith("create_") else 200)


def create_ucp_gateway(**options) -> UcpGateway:
    return UcpGateway(**options)

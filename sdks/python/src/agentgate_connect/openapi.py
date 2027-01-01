"""Import a reviewed OpenAPI 3 document into the local MCP tool registry."""

from __future__ import annotations

import asyncio
import inspect
import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote, quote_plus, unquote, urlsplit

import httpx

from ._http_pool import HttpPool, chunks
from .baseline import _number
from .gateway import CallContext, invoke
from .guides import clean_metadata
from .schema import _is_number, dumps, validate_json_schema

_TOKEN = r"[!#$%&'*+.^_\x60|~a-zA-Z0-9-]+"
_TRANSPORT_HEADERS = {
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "content-type",
    "content-encoding",
    "upgrade",
    "trailer",
    "te",
}
_RESPONSE_LIMIT = 4 << 20
_METHODS = ("get", "post", "put", "patch", "delete")
_SENSITIVE = {"authorization", "proxy-authorization", "cookie", "set-cookie"}


@dataclass(frozen=True)
class OpenApiOperation:
    method: str
    path: str
    operation_id: str | None


@dataclass(frozen=True)
class ImportedTool:
    """An unmounted tool. The gateway validates access when register is called."""

    descriptor: dict
    handler: Callable
    _pool: HttpPool | None = None

    async def aclose(self):
        if self._pool:
            await self._pool.aclose()

    def register(self, gateway):
        cfg = dict(self.descriptor)
        for field, target in [
            ("inputSchema", "input_schema"),
            ("outputSchema", "output_schema"),
            ("requiresApproval", "requires_approval"),
            ("timeoutMs", "timeout_ms"),
        ]:
            if field in cfg:
                cfg[target] = cfg.pop(field)
        gateway.tool(**cfg)(self.handler)
        if self._pool:
            gateway._closers[id(self._pool)] = self._pool.aclose
        return gateway


def _pointer(ref, document):
    if (
        not isinstance(ref, str)
        or not ref.startswith("#")
        or re.search(r"%(?![a-fA-F0-9]{2})", ref)
    ):
        raise ValueError("Expected a local OpenAPI JSON pointer")
    pointer = unquote(ref[1:], errors="strict")
    if not pointer.startswith("/") or re.search(r"~(?![01])", pointer):
        raise ValueError("Invalid OpenAPI reference")
    target = document
    for raw in pointer[1:].split("/"):
        key = raw.replace("~1", "/").replace("~0", "~")
        if isinstance(target, dict) and key in target:
            target = target[key]
        elif (
            isinstance(target, list)
            and re.fullmatch(r"0|[1-9][0-9]{0,8}", key)
            and int(key) < len(target)
        ):
            target = target[int(key)]
        else:
            raise ValueError(f"Unresolved OpenAPI reference {ref[:256]!r}")
    return target


def _declaration(value, document):
    """Parameter and requestBody references must always resolve to objects."""
    seen: set[int] = set()
    while isinstance(value, dict):
        if "$ref" not in value:
            return value
        if len(seen) >= 64 or id(value) in seen:
            raise ValueError("Cyclic or too deeply nested OpenAPI declaration")
        seen.add(id(value))
        value = _pointer(value["$ref"], document)
    raise ValueError("Expected an OpenAPI declaration object")


_SCHEMA_MAPS = {"properties", "patternProperties", "$defs", "definitions", "dependentSchemas"}
_SCHEMA_LISTS = {"allOf", "anyOf", "oneOf", "prefixItems"}
_SCHEMA_SINGLES = {
    "items",
    "additionalProperties",
    "not",
    "if",
    "then",
    "else",
    "contains",
    "propertyNames",
    "unevaluatedProperties",
    "unevaluatedItems",
}


def _inline(value, root, legacy):
    """Follow refs only at schema positions. An example or enum entry is data."""
    left = 100_000
    visiting = set()

    def walk(v, depth, schema=True):
        nonlocal left
        left -= 1
        if depth > 64 or left < 0:
            raise ValueError("OpenAPI reference expansion exceeds the import limit")
        if not schema:
            if isinstance(v, dict):
                return {k: walk(x, depth + 1, False) for k, x in v.items()}
            if isinstance(v, list):
                return [walk(x, depth + 1, False) for x in v]
            return v
        if isinstance(v, bool):
            return v
        if not isinstance(v, dict):
            raise ValueError("Expected an OpenAPI schema object or boolean")
        reference = None
        if "$ref" in v:
            target = _pointer(v["$ref"], root)
            if id(target) in visiting:
                return {}
            visiting.add(id(target))
            try:
                reference = walk(target, depth + 1)
            finally:
                visiting.remove(id(target))
            if legacy or len(v) == 1:
                return reference
        fields: dict[str, Any] = {}
        for key, item in v.items():
            if key == "$ref":
                continue
            if key in _SCHEMA_MAPS and isinstance(item, dict):
                fields[key] = {k: walk(x, depth + 1) for k, x in item.items()}
            elif key in _SCHEMA_LISTS and isinstance(item, list):
                fields[key] = [walk(x, depth + 1) for x in item]
            else:
                fields[key] = walk(item, depth + 1, key in _SCHEMA_SINGLES)
        # In 3.1 the reference and its siblings must both hold. A map overlay
        # would discard duplicate constraints such as maximum or required.
        return fields if reference is None else {"allOf": [reference, fields]}

    return walk(value, 0)


def _branches(schema):
    if isinstance(schema, dict):
        yield schema
        for key in ("allOf", "oneOf", "anyOf"):
            if key not in schema:
                continue
            if not isinstance(schema[key], list) or not schema[key]:
                raise ValueError(f"Expected nonempty OpenAPI {key}")
            for node in schema[key]:
                yield from _branches(node)


def _request_fields(schema):
    """Propagate server ownership across branches, including 3.1 $ref siblings.

    Project the public schema in place and return an independent dispatch
    guard for native calls with a custom validator or a custom descriptor.
    """
    group = list(_branches(schema))
    denied = {}
    for node in group:
        if node.get("readOnly") is True:
            return False
        props = node.get("properties", {})
        if not isinstance(props, dict):
            raise ValueError("Expected OpenAPI properties to be an object")
        for name, field in props.items():
            if any(s.get("readOnly") is True for s in _branches(field)):
                denied[name] = False

    checks = []
    for node in group:
        props = node.get("properties", {})
        nested, check = {}, {}
        for name in tuple(props):
            if name in denied:
                del props[name]
            elif (child := _request_fields(props[name])) is not None:
                nested[name] = child
        if denied and "required" in node:
            if not isinstance(node["required"], list) or not all(
                isinstance(n, str) for n in node["required"]
            ):
                raise ValueError("Expected a list of required OpenAPI field names")
            required = [name for name in node["required"] if name not in denied]
            if required:
                node["required"] = required
            else:
                del node["required"]
        for key in ("items", "additionalProperties"):
            if key in node and (child := _request_fields(node[key])) is not None:
                check[key] = child
        if "additionalProperties" in check:
            for name in props:
                nested.setdefault(name, True)
        if nested:
            check["properties"] = nested
        if check:
            checks.append(check)

    if denied:
        if schema.get("additionalProperties") is not False:
            schema.setdefault("allOf", []).append({"properties": denied.copy()})
        checks.append({"properties": denied})
    if checks:
        return checks[0] if len(checks) == 1 else {"allOf": checks}
    return None


def _normalize(schema, legacy):
    if not isinstance(schema, dict):
        return schema
    result = schema.copy()
    for field, limit in (("title", 256), ("description", 2048)):
        if isinstance(schema.get(field), str):
            result[field] = clean_metadata(schema[field], limit)
        else:
            result.pop(field, None)
    if legacy:
        if (
            result.pop("nullable", None) is True
            and isinstance(schema.get("type"), str)
            and schema["type"] != "null"
        ):
            result["type"] = [schema["type"], "null"]
        for key in ("minimum", "maximum"):
            exclusive = "exclusive" + key.capitalize()
            if result.get(exclusive) is False:
                del result[exclusive]
            elif result.get(exclusive) is True:
                if not _is_number(result.get(key)):
                    raise ValueError("OpenAPI 3.0 exclusive bounds require a numeric limit")
                result[exclusive] = result.pop(key)
    for key, value in schema.items():
        if key in _SCHEMA_MAPS and isinstance(value, dict):
            result[key] = {name: _normalize(field, legacy) for name, field in value.items()}
        elif key in _SCHEMA_LISTS and isinstance(value, list):
            result[key] = [_normalize(field, legacy) for field in value]
        elif key in _SCHEMA_SINGLES:
            result[key] = _normalize(value, legacy)
    return result


def _kind(schema, kind):
    t = schema.get("type") if isinstance(schema, dict) else None
    return t == kind or isinstance(t, list) and kind in t


def _check(p):
    query = p["in"] == "query"
    explode = p.get("explode", True)
    if (
        "content" in p
        or ("style" in p and p["style"] != ("form" if query else "simple"))
        or not isinstance(explode, bool)
        or p.get("allowReserved", False) is not False
    ):
        raise ValueError("Use scalar parameters or exploded form query arrays")
    for schema in _branches(p.get("schema")):
        if _kind(schema, "object") or (
            _kind(schema, "array")
            and (
                not query
                or not explode
                or any(
                    _kind(node, "array") or _kind(node, "object")
                    for node in _branches(schema.get("items"))
                )
            )
        ):
            raise ValueError("Use scalar parameters or exploded form query arrays")


def _parameters(document, item, op, sensitive, legacy):
    unique = {}
    for source in (item, op):
        params = source.get("parameters")
        if params is None or params == "":
            continue
        if not isinstance(params, list):
            raise ValueError("Expected a list of OpenAPI parameters")
        for raw in params:
            p = _declaration(raw, document).copy()
            loc, name = p.get("in"), p.get("name")
            if not isinstance(name, str) or not name.strip():
                raise ValueError("Missing OpenAPI parameter name")
            if loc not in ("path", "query", "header", "cookie"):
                raise ValueError("Unsupported OpenAPI parameter location")
            if loc == "cookie":
                continue
            if loc == "header":
                if not re.fullmatch(_TOKEN, name):
                    raise ValueError("Invalid OpenAPI header name")
                name = name.lower()
                if name in _TRANSPORT_HEADERS or name in _SENSITIVE and not sensitive:
                    continue
            if "required" in p and not isinstance(p["required"], bool):
                raise ValueError("Invalid OpenAPI parameter requirement")
            if "schema" in p:
                p["schema"] = _inline(p["schema"], document, legacy)
            unique[loc, name] = p
    return list(unique.values())


def _json_media(media):
    """Prefer application/json to a compatible, explicitly declared +json type."""
    if not isinstance(media, dict):
        raise ValueError("Missing OpenAPI request body content")
    selected = None
    for raw in media:
        if not isinstance(raw, str) or not re.fullmatch(r"[\x20-\x7e]+", raw):
            continue
        kind, *options = raw.split(";")
        kind = kind.strip().lower()
        if "*" in kind or not re.fullmatch(rf"{_TOKEN}/{_TOKEN}", kind):
            continue
        for option in options:
            name, equal, value = option.strip().partition("=")
            name, value = name.strip().lower(), value.strip()
            if (
                not equal
                or not re.fullmatch(_TOKEN, name)
                or not re.fullmatch(rf'{_TOKEN}|"[^"]*"', value)
                or name == "charset"
                and value.lower().strip('"') not in ("utf-8", "utf8")
            ):
                break
        else:
            if kind == "application/json":
                return raw
            if selected is None and kind.endswith("+json") and len(kind.split("/")[1]) > 5:
                selected = raw
    if selected is None:
        raise ValueError("Only JSON or +json OpenAPI request bodies are supported")
    return selected


def _input_schema(document, operation, parameters, legacy):
    required, properties = [], {}
    for p in parameters:
        _check(p)
        name = p["name"]
        if name in properties:
            raise ValueError("Ambiguous OpenAPI parameter name")
        field = p.get("schema", {"type": "string"})
        if isinstance(field, dict) and p.get("description"):
            field["description"] = p["description"]
        properties[name] = field
        if p.get("required") or p["in"] == "path":
            required.append(name)
    media_type = guard = None
    if "requestBody" in operation:
        if "body" in properties:
            raise ValueError("Reserved OpenAPI body parameter")
        body = _declaration(operation["requestBody"], document)
        if "required" in body and not isinstance(body["required"], bool):
            raise ValueError("Invalid OpenAPI body requirement")
        media_type = _json_media(body.get("content"))
        part = body["content"][media_type]
        if not isinstance(part, dict):
            raise ValueError("Invalid request body media type declaration")
        field = _inline(part.get("schema", {"type": "object"}), document, legacy)
        guard = _request_fields(field)
        properties["body"] = field
        if body.get("required"):
            required.append("body")
    schema = {"type": "object", "properties": properties}
    if required:
        schema["required"] = required
    return _normalize(schema, legacy), media_type, guard


def _parts(path):
    if re.search("%(?![a-fA-F0-9]{2})", path):
        raise ValueError("Invalid path encoding")
    return [unquote(s, errors="strict").lower() for s in path.split("/") if s]


def _match(pattern, s):
    if "{" not in pattern:
        return s == pattern
    return s.startswith(pattern.partition("{")[0]) and s.endswith(pattern.rpartition("}")[2])


def _string(v):
    if isinstance(v, str):
        return v
    if isinstance(v, bool):
        return str(v).lower()
    if type(v) is int:
        return str(v)
    if _is_number(v):
        return _number(v)
    raise ValueError("Unsupported parameter value")


def _form(v):
    return quote_plus(v, safe="*").replace("~", "%7E")


def _request(operation, parameters, args, routes):
    path = operation.path
    query: list[str] = []
    headers: dict[str, str] = {}
    for p in parameters:
        key, loc = p["name"], p["in"]
        value = args.get(key)
        if value is None:
            continue
        if loc == "query" and isinstance(value, list) and p.get("explode", True):
            query.extend(_form(key) + "=" + _form(_string(v)) for v in value)
            continue
        s = _string(value)
        if loc == "path":
            if not s or s in (".", "..") or re.search(r"[/\\\x00-\x1f\x7f]|%[0-9A-Fa-f]{2}", s):
                raise ValueError("Expected a single unencoded path segment")
            path = path.replace("{" + key + "}", quote(s, safe="!'()*"), 1)
        elif loc == "query":
            query.append(_form(key) + "=" + _form(s))
        elif loc == "header":
            headers[key.lower()] = s
    if "{" in path:
        raise ValueError("Unresolved OpenAPI path")
    parts = _parts(path)
    for route, methods, pattern in routes:
        if (
            route != operation.path
            and len(pattern) == len(parts)
            and (operation.method in methods or "$ref" in methods)
            and ("{" in operation.path or "{" not in route)
            and all(_match(x, y) for x, y in zip(pattern, parts, strict=True))
        ):
            raise ValueError("Request must resolve to a unique OpenAPI operation")
    return path + ("?" + "&".join(query) if query else ""), headers


async def _send(pool, request):
    # The gateway (or the direct handler below) enforces one overall deadline.
    # httpx's independent five-second read timeout can interrupt an accepted job.
    response = await pool.send(request, stream=True, timeout=None)
    try:
        if response.is_redirect:
            raise ValueError("Unexpected upstream redirect")
        payload = bytearray()
        async for chunk in chunks(response, _RESPONSE_LIMIT):
            payload.extend(chunk)
        text = payload.decode(response.encoding or "utf-8", errors="replace")
        if not response.is_success:
            text = f"HTTP {response.status_code} {response.reason_phrase}\n\n{text}"
            return {"isError": True, "content": [{"type": "text", "text": text}]}
        return {"content": [{"type": "text", "text": text}]}
    finally:
        await response.aclose()


def _handler(
    base,
    routes,
    operation,
    parameters,
    media_type,
    guard,
    headers,
    upstream_auth,
    auth_header,
    pool,
    descriptor,
):
    async def handle(args, context=None):
        native = isinstance(context, CallContext)
        run = context.gateway._call if native else invoke
        loop = asyncio.get_running_loop()
        deadline = getattr(context, "deadline", None)
        if deadline is None:
            deadline = loop.time() + descriptor.get("timeoutMs", 30_000) / 1000
        if not native:
            # Registered calls have already passed the gateway's validator.
            issue = validate_json_schema(descriptor["inputSchema"], args)
            if issue:
                raise ValueError(f"Invalid OpenAPI arguments: {issue}")

        if guard is not None and "body" in args and validate_json_schema(guard, args["body"]):
            raise ValueError("OpenAPI request contains a read-only property")

        def active():
            if loop.time() >= deadline or (native and context.canceled.is_set()):
                raise TimeoutError("OpenAPI tool deadline expired")

        async with asyncio.timeout_at(deadline):
            active()
            path, values = _request(operation, parameters, args, routes)
            target = urlsplit(base)
            if (
                target.scheme not in ("http", "https")
                or not target.hostname
                or target.username is not None
                or "?" in base
                or "#" in base
                or "\\" in base
            ):
                raise ValueError("Configure a fixed upstream HTTP base URL")
            body = None
            if media_type is not None and "body" in args:
                values["content-type"] = media_type
                body = dumps(args["body"]).encode("utf-8")
            configured = await run(headers, operation) if callable(headers) else headers
            for key, value in (configured or {}).items():
                values[key.lower()] = value
            if upstream_auth is not None:
                active()
                secret = await run(upstream_auth) if callable(upstream_auth) else upstream_auth
                values[auth_header.lower()] = (
                    await secret if inspect.isawaitable(secret) else secret
                )
            request = httpx.Request(
                operation.method.upper(), base + path, headers=values, content=body
            )
            active()
            return await _send(pool, request)

    return handle


def _label(value):
    return value if isinstance(value, str) and value.strip() else None


def import_openapi_tools(
    document: dict | str,
    *,
    parse_document=None,
    base_url: str | None = None,
    filter: Callable[[OpenApiOperation], bool] | None = None,
    name=None,
    headers=None,
    include_sensitive_headers=False,
    upstream_auth=None,
    auth_header="authorization",
    transport: httpx.AsyncBaseTransport | None = None,
    require_approval=None,
    scopes: Callable[[OpenApiOperation], Iterable[str]] | None = None,
    public: Callable[[OpenApiOperation], bool] | None = None,
) -> list[ImportedTool]:
    """Import reviewed OpenAPI 3 operations without fetching or executing them.

    Select a fixed base URL and explicit tool policies. The host provides service
    credentials at call time. Header hooks may be synchronous or asynchronous.
    Use aclose() on tools you invoke directly, or close the owning gateway.
    """
    if isinstance(document, str):
        if parse_document is None:
            raise ValueError("A text document requires a parser")
        document = parse_document(document)
    if not isinstance(document, dict):
        raise ValueError("Expected an OpenAPI object")
    if "swagger" in document:
        raise ValueError("Swagger 2.0 is not supported. Use OpenAPI 3.")
    legacy = bool(re.match(r"3\.0(?:\.|$)", _label(document.get("openapi")) or ""))
    if base_url is None:
        servers = document.get("servers") or [{}]
        if not isinstance(servers, list) or not isinstance(servers[0], dict):
            raise ValueError("Expected a list of OpenAPI servers")
        base_url = servers[0].get("url", "")
    if not isinstance(base_url, str):
        raise ValueError("Expected a string OpenAPI server URL")
    base = base_url.rstrip("/")
    paths = document.get("paths", {})
    if not isinstance(paths, dict):
        raise ValueError("Expected OpenAPI paths")
    routes = [
        (path, item, _parts(path))
        for path, item in paths.items()
        if isinstance(path, str) and path.startswith("/") and isinstance(item, dict)
    ]
    names, tools = set(), []
    pool = HttpPool(transport)
    for path, item, _ in routes:
        for method in _METHODS:
            op = item.get(method)
            if not isinstance(op, dict):
                continue
            operation = OpenApiOperation(method, path, _label(op.get("operationId")))
            if filter and not filter(operation):
                continue
            raw = (
                (_label(name(operation)) if name else None)
                or operation.operation_id
                or method + "_" + path
            )
            key = re.sub(r"[^A-Za-z0-9-]+", "_", raw).strip("_")[:64] or "tool"
            if key in names:
                raise ValueError("Duplicate imported tool name")
            names.add(key)
            parameters = _parameters(document, item, op, include_sensitive_headers, legacy)
            schema, media_type, guard = _input_schema(document, op, parameters, legacy)
            desc = (
                _label(op.get("summary"))
                or _label(op.get("description"))
                or method.upper() + " " + path
            )
            tool = {"name": key, "description": clean_metadata(desc), "inputSchema": schema}
            permissions = list(scopes(operation)) if scopes else []
            if permissions:
                tool["scopes"] = permissions
            elif public and public(operation) is True:
                tool["public"] = True
            if require_approval and require_approval(operation):
                tool["requiresApproval"] = True
            try:
                dumps(tool).encode("utf-8")
            except (TypeError, ValueError, RecursionError) as exc:
                raise ValueError(f"Non-JSON OpenAPI definition for {key}") from exc
            handler = _handler(
                base,
                routes,
                operation,
                parameters,
                media_type,
                guard,
                headers,
                upstream_auth,
                auth_header,
                pool,
                tool,
            )
            tools.append(ImportedTool(tool, handler, pool))
    return tools

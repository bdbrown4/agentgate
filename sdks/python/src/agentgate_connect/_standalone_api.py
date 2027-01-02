"""Narrow, bounded transport profile for standalone OpenAPI operations."""

import asyncio
import re

import httpx

from ._http_pool import USER_AGENT, chunks, tls_context
from ._protocol import strict_json
from ._public import public_client
from ._standalone import array, obj, require, text
from .openapi import ImportedTool, import_openapi_tools

_LIMIT = 1 << 20


class _Transport(httpx.AsyncBaseTransport):
    def __init__(self, source, method, body):
        self.source = source
        self.method = method.upper()
        self.body = body
        self.base = httpx.URL(source["url"].rstrip("/") + "/")

    async def handle_async_request(self, request):
        url = request.url
        require(
            url.scheme == self.base.scheme
            and url.netloc == self.base.netloc
            and not url.userinfo
            and not url.fragment
            and url.raw_path.startswith(self.base.raw_path)
            and re.fullmatch(rb"[a-zA-Z0-9._~/-]+", url.raw_path.split(b"?")[0])
            and request.method == self.method
        )
        content = await request.aread()
        headers = {"accept": "application/json"}
        if "headers" in self.source:
            headers.update(self.source["headers"]())
        if content:
            require(self.body)
            obj(strict_json(content))
            headers["content-type"] = "application/json"
        outgoing = httpx.Request(self.method, url, content=content, headers=headers)
        outgoing.headers.setdefault("user-agent", USER_AGENT)
        outgoing.headers["accept-encoding"] = "identity"
        timeout = self.source["timeoutMs"] / 1000
        cm = (
            public_client(outgoing, timeout)
            if self.source["_pinPublic"]
            else httpx.AsyncClient(timeout=timeout, trust_env=False, verify=await tls_context())
        )
        async with asyncio.timeout(timeout), cm as client:
            response = await client.send(outgoing, follow_redirects=False, stream=True)
            try:
                mime = response.headers.get("content-type", "").split(";")[0].lower().strip()
                require(
                    response.is_success and (mime == "application/json" or mime.endswith("+json"))
                )
                data = bytearray()
                async for chunk in chunks(response, _LIMIT):
                    data.extend(chunk)
                return httpx.Response(200, json=obj(strict_json(bytes(data))))
            finally:
                await response.aclose()


def _tool(document, source, name, policy):
    matches = [
        (path, method, item, op)
        for path, item in obj(document["paths"]).items()
        for method, op in obj(item).items()
        if isinstance(op, dict) and op.get("operationId") == name
    ]
    require(len(matches) == 1)
    path, method, item, op = matches[0]
    require(method in ("get", "post") and path.startswith("/") and not path.endswith("//"))
    segments = path.removesuffix("/")[1:].split("/")
    require(
        all(
            v not in (".", "..") and re.fullmatch(r"[A-Za-z0-9_.~-]+|\{[a-zA-Z0-9_]+\}", v)
            for v in segments
        )
    )
    slots = [v[1:-1] for v in segments if v.startswith("{")]
    names = set()
    variables = []
    for param in array(item.get("parameters", [])) + array(op.get("parameters", [])):
        key = text(obj(param)["name"], _LIMIT, r"[a-zA-Z0-9][a-zA-Z0-9._-]*")
        require(
            "$ref" not in param
            and param["in"] in ("path", "query")
            and key not in names
            and key != "body"
        )
        names.add(key)
        if param["in"] == "path":
            variables.append(key)
    require(sorted(variables) == sorted(slots))
    body = "requestBody" in op
    if body:
        require(
            method == "post"
            and isinstance(obj(obj(op["requestBody"])["content"])["application/json"], dict)
        )
    (tool,) = import_openapi_tools(
        document,
        base_url=source["url"],
        filter=lambda x: x.operation_id == name,
        transport=_Transport(source, method, body),
    )
    info = dict(
        tool.descriptor,
        name=source["namespace"] + "__" + name,
        timeoutMs=source["timeoutMs"],
        **policy,
    )
    info["inputSchema"].update(type="object", additionalProperties=False)

    async def handle(args, context):
        try:
            for slot in slots:
                v = args[slot]
                require(
                    type(v) in (int, float, str)
                    and re.fullmatch("[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*", str(v))
                )
            if "body" in args:
                require(body and isinstance(args["body"], dict))
            result = await tool.handler(args, context)
            return dict(result, structuredContent=obj(strict_json(result["content"][0]["text"])))
        except Exception:
            return {
                "isError": True,
                "content": [
                    {"type": "text", "text": "The upstream API could not complete the request."}
                ],
            }

    return ImportedTool(info, handle)


def api_tools(document, source, selected):
    text(document["openapi"], pattern=r"3\.[01](?:\.\d+)?")
    return [_tool(document, source, name, policy) for name, policy in selected.items()]

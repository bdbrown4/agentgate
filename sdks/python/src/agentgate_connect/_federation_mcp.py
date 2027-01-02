"""Import only selected metadata and call with a fresh upstream session."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

from ._federation_http import background, exchange_expired
from ._federation_params import compile_param_headers, field_value
from ._version import __version__
from .federation_inventory import _contract, _require, _version
from .gateway import MCP_VERSIONS
from .guides import clean_metadata
from .openapi import ImportedTool
from .schema import compact_descriptor, dumps

_MODERN = "2026-07-28"
_HINTS = ("destructiveHint", "readOnlyHint", "openWorldHint", "idempotentHint")


@asynccontextmanager
async def _connection(s, startup=False):
    if s.version == _MODERN:

        async def modern(method, params, fields=None):
            headers = {"mcp-protocol-version": _MODERN, "mcp-method": method}
            if method == "tools/call":
                headers["mcp-name"] = field_value(params["name"])
                headers.update(fields or {})
            meta = {
                "io.modelcontextprotocol/protocolVersion": _MODERN,
                "io.modelcontextprotocol/clientCapabilities": {},
            }
            return (await s.exchange(method, dict(params, _meta=meta), headers))[0]

        yield modern
        return
    result, h = await s.exchange(
        "initialize",
        {
            "protocolVersion": "2025-11-25",
            "capabilities": {},
            "clientInfo": {"name": "agentgate", "version": __version__},
        },
    )
    session = h.get("mcp-session-id")
    headers = {"mcp-session-id": session} if session else {}
    try:
        v = result.get("protocolVersion")
        _require(v in MCP_VERSIONS and v != _MODERN)
        if startup:
            s.update(**_version(v, (result.get("serverInfo") or {}).get("version"), True))
        headers["mcp-protocol-version"] = v
        await s.exchange("notifications/initialized", {}, headers, notification=True)

        async def request(method, params, fields=None):
            return (await s.exchange(method, params, headers))[0]

        yield request
    finally:
        if session:
            background(s.exchange("close", headers=headers))


def _descriptor(raw):
    for key in ("inputSchema", "outputSchema"):
        if key == "outputSchema" and key not in raw:
            continue
        value = raw.get(key)
        _require(
            isinstance(value, dict) and value.get("type") == "object" and "~standard" not in value
        )
    item = {"inputSchema": raw["inputSchema"]}
    for key, limit in (("title", 256), ("description", 2048)):
        if isinstance(raw.get(key), str):
            item[key] = clean_metadata(raw[key], limit)
    if "outputSchema" in raw:
        # Remove remote compact annotations without changing the upstream argument schema.
        normalized, project = compact_descriptor(
            {"inputSchema": {"type": "object"}, "outputSchema": raw["outputSchema"]}
        )
        output = normalized["outputSchema"]
        item["outputSchema"] = output["anyOf"][0] if project is not None else output
    ann = raw.get("annotations", {})
    _require(isinstance(ann, dict) and all(type(ann[k]) is bool for k in _HINTS if k in ann))
    return item


def _handler(s, name, bindings):
    async def handle(args, ctx):
        deadline = ctx.deadline

        def expired() -> bool:
            return deadline is not None and asyncio.get_running_loop().time() >= deadline

        token = exchange_expired.set(expired)
        try:
            async with _connection(s) as request:
                result = await request(
                    "tools/call",
                    {"name": name, "arguments": args},
                    bindings(args) if bindings else None,
                )
            _require(
                isinstance(result, dict)
                and "error" not in result
                and result.get("isError", False) is False
                and result.get("resultType", "complete") == "complete"
                and isinstance(result.get("content"), list)
                and all(
                    isinstance(part, dict) and isinstance(part.get("type"), str)
                    for part in result["content"]
                )
                and isinstance(result.get("structuredContent", {}), dict)
            )
            return {k: result[k] for k in ("content", "structuredContent") if k in result}
        except Exception:
            return {
                "isError": True,
                "content": [
                    {
                        "type": "text",
                        "text": "The upstream MCP tool could not complete the request.",
                    }
                ],
            }
        finally:
            exchange_expired.reset(token)

    return handle


async def discover(s):
    timer = asyncio.timeout((s.timeout_ms or 30000) / 1000)
    token = exchange_expired.set(timer.expired)
    try:
        async with timer, _connection(s, True) as request:
            if s.version == _MODERN:
                info = await request("server/discover", {})
                _require(
                    isinstance(info.get("supportedVersions"), list)
                    and _MODERN in info["supportedVersions"]
                )
                server = (
                    (info.get("_meta") or {}).get("io.modelcontextprotocol/serverInfo")
                    or info.get("serverInfo")
                    or {}
                )
                s.update(
                    **_version(_MODERN, server.get("version") if isinstance(server, dict) else None)
                )
            selected = {}
            cursors = set()
            params: dict[str, str] = {}
            for _ in range(20):
                page = await request("tools/list", params)
                _require(isinstance(page.get("tools"), list))
                for raw in page["tools"]:
                    name = raw.get("name")
                    _require(isinstance(name, str))
                    if name in s.selection:
                        _require(name not in selected)
                        selected[name] = _descriptor(raw)
                if "nextCursor" not in page:
                    break
                cursor = page["nextCursor"]
                _require(isinstance(cursor, str) and cursor and cursor not in cursors)
                cursors.add(cursor)
                params = {"cursor": cursor}
            else:
                raise ValueError()
        tools = []
        for name, policy in s.selection.items():
            desc = dict(selected[name], name=s.namespace + "__" + name)
            for k in ("annotations", "public", "scopes", "requiresApproval"):
                if k in policy and (policy[k] or k == "annotations"):
                    desc[k] = policy[k]
            if s.timeout_ms:
                desc["timeoutMs"] = s.timeout_ms
            # Import only contracts that can be published by this gateway.
            dumps(desc).encode("utf-8")
            bindings = compile_param_headers(desc["inputSchema"]) if s.version == _MODERN else None
            tools.append(ImportedTool(desc, _handler(s, name, bindings)))
        s.update(contractFingerprint=_contract([t.descriptor for t in tools]))
        return tools
    except Exception:
        s.update(status="failed")
        raise RuntimeError("Federation discovery failed for " + s.namespace) from None
    finally:
        exchange_expired.reset(token)

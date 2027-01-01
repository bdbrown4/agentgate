"""Opt-in tests of read-only tools against application-owned, isolated adapters."""

from __future__ import annotations

import asyncio
import json
import math
from collections.abc import Awaitable, Callable
from inspect import isawaitable
from typing import Any, TypedDict
from uuid import uuid4

Fields = dict[str, Any]


class ContractRequest(TypedDict):
    """POST this JSON body to the indicated relative path with the supplied headers."""

    path: str
    headers: dict[str, str]
    body: Fields


class ContractResponse(TypedDict):
    """Return HTTP status and the decoded JSON-RPC envelope."""

    status: int
    body: Fields


class ContractFailure(AssertionError):
    """Fixed labels only. No application values or adapter exceptions are included."""

    def __init__(self, protocol: str, stage: str):
        self.protocol = protocol
        self.stage = stage
        super().__init__(f"Read-only contract failed: {protocol}/{stage}")


def _require(value: Any) -> None:
    if not value:
        raise ValueError("Invalid contract value")


def _record(value: Any) -> Fields:
    _require(isinstance(value, dict))
    return value


def _text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _copy(value: Any) -> Any:
    if value is None or isinstance(value, (str, bool)):
        return value
    if isinstance(value, (int, float)):
        if isinstance(value, float):
            _require(math.isfinite(value))
            if not value.is_integer():
                return value
        _require(abs(value) <= 2**53 - 1)
        return int(value)
    if isinstance(value, list):
        return [_copy(item) for item in value]
    _require(isinstance(value, dict) and all(isinstance(k, str) for k in value))
    return {key: _copy(item) for key, item in value.items()}


def _snapshot(value: Any) -> str:
    record = _record(_copy(value))
    _require(record)
    # JSON distinguishes True from 1 even though Python's equality does not.
    return json.dumps(record, sort_keys=True, allow_nan=False)


def _request(tool: str, args: Fields, mcp: bool, rpc_id: str) -> ContractRequest:
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if mcp:
        headers["Accept"] += ", text/event-stream"
        params: Fields = {"name": tool, "arguments": args}
    else:
        headers["A2A-Version"] = "1.0"
        params = {
            "message": {"messageId": str(uuid4()), "role": "ROLE_USER", "parts": [{"data": args}]},
            "configuration": {"acceptedOutputModes": ["application/json"]},
        }
    return {
        "path": "/mcp" if mcp else "/a2a",
        "headers": headers,
        "body": {
            "id": rpc_id,
            "jsonrpc": "2.0",
            "method": "tools/call" if mcp else "SendMessage",
            "params": params,
        },
    }


def _decode(reply: ContractResponse, rpc_id: str, mcp: bool) -> Fields:
    body = _record(reply["body"])
    _require(
        reply["status"] == 200
        and body["jsonrpc"] == "2.0"
        and body["id"] == rpc_id
        and "error" not in body
    )
    result = _record(body["result"])
    if mcp:
        _require(isinstance(result["content"], list))
        if result.get("isError") is True:
            first = _record(result["content"][0])
            _require(
                first["type"] == "text"
                and _text(first["text"])
                and "structuredContent" not in result
            )
            return {"toolError": first["text"]}
        _require(result.get("isError", False) is False)
        return {"data": _record(result["structuredContent"])}
    message = _record(result["message"])
    _require(
        "task" not in result and message["role"] == "ROLE_AGENT" and _text(message["messageId"])
    )
    _require(isinstance(message["parts"], list) and len(message["parts"]) == 1)
    part = _record(message["parts"][0])
    _require(not {"text", "raw", "url"}.intersection(part))
    return {"data": _record(part["data"])}


async def _resolve(value):
    return await value if isawaitable(value) else value


async def run_read_only_contract(
    *,
    tool: str,
    input: Fields,
    expected: Fields,
    observe: Callable[[], Fields | Awaitable[Fields]],
    exchange: Callable[[ContractRequest], ContractResponse | Awaitable[ContractResponse]],
    web_mcp: Callable[[str, Fields], Fields | Awaitable[Fields]],
    project: Callable[[Fields], Fields | Awaitable[Fields]] | None = None,
) -> list[str]:
    """Run MCP, browser WebMCP and A2A 1.0 once each, in order.

    Observe returns a nonempty JSON object. WebMCP returns {"data": object} or
    {"toolError": text} for a confirmed tool error. Project maps either outcome
    to a nonempty object for exact comparison with expected. Adapters own I/O
    and timeouts. Use disposable fixtures, since this cannot roll back writes.
    """
    protocol = stage = "setup"
    try:
        _require(_text(tool) and all(map(callable, (observe, exchange, web_mcp))))
        _require(project is None or callable(project))
        args = _record(_copy(input))
        target = _snapshot(expected)
        baseline = None
        passed = []
        for protocol in ("mcp", "webmcp", "a2a"):
            stage = "before"
            before = _snapshot(await _resolve(observe()))
            if baseline is None:
                baseline = before
            stage = "state"
            _require(before == baseline)
            rpc_id = str(uuid4())
            stage = "invoke"
            try:
                if protocol == "webmcp":
                    reply = await _resolve(web_mcp(tool, _copy(args)))
                else:
                    reply = await _resolve(
                        exchange(_request(tool, _copy(args), protocol == "mcp", rpc_id))
                    )
            finally:
                stage = "after"
                after = _snapshot(await _resolve(observe()))
                stage = "state"
                _require(before == after)
                stage = "invoke"
            stage = "response"
            result = _record(
                _copy(reply if protocol == "webmcp" else _decode(reply, rpc_id, protocol == "mcp"))
            )
            _require(
                len(result) == 1
                and (isinstance(result.get("data"), dict) or _text(result.get("toolError")))
            )
            stage = "project"
            actual = _snapshot(
                await _resolve(project(result)) if project is not None else result["data"]
            )
            stage = "expect"
            _require(actual == target)
            passed.append(protocol)
        return passed
    except Exception:
        pass
    raise ContractFailure(protocol, stage)


class TransactionContractFailure(AssertionError):
    """Fixed step and stage labels. Adapter exceptions and business data stay private."""

    def __init__(self, step: str, stage: str):
        self.step, self.stage = step, stage
        super().__init__(f"Transaction contract failed: {step}/{stage}")


async def run_transaction_contract(
    *,
    routes: list[str] | tuple[str, ...],
    scenario: str,
    before: Fields,
    after: Fields,
    invoke: Callable[[str, str], Fields | Awaitable[Fields]],
    observe: Callable[[], Fields | Awaitable[Fields]],
    reference: str = "",
    uncertain: Fields | None = None,
    restart: Callable[[], Any] | None = None,
) -> list[str]:
    """Run one isolated purchase across adapters. These checks perform writes and cannot undo them."""
    step, stage = "setup", "setup"
    try:
        _require(isinstance(routes, (list, tuple)))
        names = list(routes)
        _require(2 <= len(names) <= 16 and len(set(names)) == len(names))
        _require(
            all(
                type(r) is str
                and 1 <= len(r) <= 64
                and all(c.isascii() and (c.isalnum() or c in "._:/-") for c in r)
                for r in names
            )
        )
        _require(
            scenario in ("race", "recovery", "failed", "cancelled")
            and callable(invoke)
            and callable(observe)
        )
        initial, final = _snapshot(before), _snapshot(after)
        terminal = "succeeded" if scenario in ("race", "recovery") else scenario
        if terminal == "succeeded":
            _require(
                type(reference) is str
                and 1 <= len(reference) <= 256
                and all("!" <= c <= "~" for c in reference)
                and initial != final
            )
        else:
            _require(reference == "")
        if scenario == "recovery":
            lost = _snapshot(uncertain)
            _require(callable(restart) and lost != initial)

        async def check(expected: str):
            nonlocal stage
            stage = "observe"
            current = _snapshot(await _resolve(observe()))
            stage = "state"
            _require(current == expected)

        async def one(route: str, action: str):
            return _copy(await _resolve(invoke(route, action)))

        async def call(action: str, targets: list[str], state: str, expect: str):
            nonlocal step, stage
            step = action
            replies = await asyncio.gather(
                *(one(r, action) for r in targets), return_exceptions=True
            )
            await check(state)
            stage = "invoke"
            _require(not any(isinstance(r, BaseException) for r in replies))
            stage = "response"
            settled = False
            for result in replies:
                reply = _record(result)
                _require(reply.keys() <= {"status", "reference"})
                status = reply["status"]
                _require(reply.get("reference", "") == (reference if status == "succeeded" else ""))
                if expect == "pending":
                    _require(status in ("running", "unknown"))
                elif status == expect:
                    settled = True
                else:
                    _require(len(targets) > 1 and status == "running")
            _require(expect == "pending" or settled)

        await check(initial)
        for name in names:
            await call("denied", [name], initial, "forbidden")
        if scenario == "recovery" and restart is not None:
            await call("execute", [names[0]], lost, "pending")
            step = "restart"
            try:
                await _resolve(restart())
            finally:
                await check(lost)
                stage = "invoke"
            for name in names[1:]:
                await call("retry", [name], lost, "pending")
            await call("recover", [names[1]], final, "succeeded")
        else:
            await call("execute", names if scenario == "race" else names[:1], final, terminal)
        for name in names:
            await call("retry", [name], final, terminal)
            await call("altered", [name], final, "conflict")
            await call("denied", [name], final, "forbidden")
        return names
    except Exception:
        pass
    raise TransactionContractFailure(step, stage)

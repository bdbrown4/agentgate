"""Stateful and stateless MCP over Streamable HTTP, including live progress."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import time
import uuid
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse

from ._protocol import strict_json
from .discovery import media, merge_vary
from .gateway import (
    MCP_VERSIONS,
    AgentGateway,
    CallContext,
    Entry,
    InputIssue,
    Principal,
    anonymous,
    no_progress,
)
from .schema import dumps, validate_json_schema

log = logging.getLogger("agentgate")
VERSION_KEY = "io.modelcontextprotocol/protocolVersion"
CAPS_KEY = "io.modelcontextprotocol/clientCapabilities"
INFO_KEY = "io.modelcontextprotocol/serverInfo"
CURRENT = MCP_VERSIONS[0]
_Json = dict[str, Any]


def error(rid, code, message, status=200, data=None):
    err = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return JSONResponse({"jsonrpc": "2.0", "id": rid, "error": err}, status)


def result(rid, value, headers=None):
    return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": value}, headers=headers)


def _metadata(value):
    meta = value.get("_meta")
    return meta if isinstance(meta, dict) else {}


def failed(text):
    return {"isError": True, "content": [{"type": "text", "text": text}]}


def frame(obj):
    return "event: message\ndata: " + dumps(obj) + "\n\n"


def _id(obj):
    return (
        obj.get("id")
        if isinstance(obj, dict) and type(obj.get("id")) in (str, int, float)
        else None
    )


def _decode(value):
    if value.startswith("=?base64?") and value.endswith("?="):
        try:
            return base64.b64decode(value[9:-2], validate=True).decode()
        except ValueError:
            return ""
    return value


@dataclass
class Session:
    owner: str
    version: str
    anonymous: bool
    last_used: float = field(default_factory=time.monotonic)
    in_use: int = 0
    streams: set[asyncio.Queue] = field(default_factory=set)


class _PendingApproval(dict):
    """Internal marker that cannot be supplied in a tool's JSON data."""


@dataclass(slots=True)
class _Result:
    """Keep operation data separate from HTTP headers and the JSON-RPC envelope."""

    value: _Json
    session_id: str | None = None

    def outcome(self) -> str:
        if (
            isinstance(self.value, _PendingApproval)
            or self.value.get("resultType") == "input_required"
        ):
            return "pending"
        if self.value.get("isError") or self.value.get("error"):
            return "error"
        return "success"

    def response(self, rid, method: str, modern: bool, server_info: _Json) -> Response:
        if not modern:
            headers = {"mcp-session-id": self.session_id} if self.session_id else None
            return result(rid, self.value, headers)

        output = {
            "resultType": "complete",
            **self.value,
            "_meta": {**_metadata(self.value), INFO_KEY: server_info},
        }
        headers = {}
        if method == "server/discover":
            output.update(ttlMs=3600000, cacheScope="public")
        elif method in ("tools/list", "resources/list", "prompts/list", "resources/read"):
            output.update(ttlMs=60000, cacheScope="private")
            headers = {"cache-control": "private, no-store", "vary": "authorization, x-api-key"}
        return result(rid, output, headers)


def _argument_kind(value: object) -> str:
    # JSON booleans must be classified before integers in Python.
    if isinstance(value, list):
        return "array"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, str):
        return "string"
    if isinstance(value, int) or (isinstance(value, float) and value.is_integer()):
        return "integer"
    return "number"


def _params(message: _Json) -> _Json:
    value = message.get("params")
    return value if isinstance(value, dict) else {}


def _cancelling() -> bool:
    task = asyncio.current_task()
    return task is not None and task.cancelling() > 0


@dataclass(frozen=True, slots=True)
class _ToolCall:
    """Approval sees the original params even when the tool receives projected arguments."""

    entry: Entry
    ctx: CallContext
    params: _Json
    args: _Json
    modern: bool
    compact: bool


class McpServer:
    def __init__(self, gateway: AgentGateway):
        self.g = gateway
        self.sessions: OrderedDict[str, Session] = OrderedDict()
        self.draining = False
        self.inflight: dict[tuple, dict[asyncio.Task, CallContext]] = {}

    def ids(self):
        return list(self.sessions)

    def send(self, session_id, message):
        session = self.sessions.get(session_id)
        if not session:
            return False
        for q in list(session.streams):
            if q.full():
                q.get_nowait()
                q.put_nowait(None)
                session.streams.remove(q)
            else:
                q.put_nowait(frame(message))
        return True

    def broadcast(self, message):
        for session_id in self.ids():
            self.send(session_id, message)

    def close(self, session_id):
        if session := self.sessions.pop(session_id, None):
            for queue in session.streams:
                if queue.full():
                    queue.get_nowait()
                queue.put_nowait(None)
            return True
        return False

    def close_all(self):
        """End all streams and stop issuing sessions before the server waits for connections."""
        self.draining = True
        for key in self.ids():
            self.close(key)

    def _touch(self, sid: str, session: Session | None) -> None:
        if session and self.sessions.get(sid) is session:
            session.last_used = time.monotonic()
            self.sessions.move_to_end(sid)

    def _session(self, caller, requested):
        if self.draining:
            return None
        version = requested if requested in self.g.versions else self.g.versions[0]
        sid = str(uuid.uuid4())
        used, idle = 0, None
        cutoff = time.monotonic() - 3600
        for key, old in list(self.sessions.items()):
            busy = old.streams or old.in_use
            if not busy and old.last_used < cutoff:
                self.close(key)
                continue
            if old.anonymous != caller.anonymous or (
                not caller.anonymous and old.owner != caller.id
            ):
                continue
            used += 1
            if not busy and idle is None:
                idle = key
        if len(self.sessions) >= self.g.max_sessions or used >= self.g.max_sessions_per_principal:
            if idle is None:
                return None
            self.close(idle)
        self.sessions[sid] = Session(
            anonymous(sid).id if caller.anonymous else caller.id, version, caller.anonymous
        )
        return sid, version

    def _channel(self, req, caller, sid, session):
        if req.headers.get("mcp-protocol-version", "") >= CURRENT:
            return Response(status_code=405)
        if req.method == "DELETE" and caller.anonymous:
            return Response(status_code=405, headers={"allow": "GET, POST"})
        if req.method == "GET":
            quality, explicit = media(",".join(req.headers.getlist("accept")), "text/event-stream")
            if not sid or not quality or not explicit:
                return error(None, -32600, "Session id and text/event-stream required", 400)
        if not session:
            return error(None, -32001, "Session not found", 404)
        if req.method == "DELETE":
            self.close(sid)
            return Response(status_code=204)
        if len(session.streams) >= 5:
            return error(None, -32600, "Too many open streams for this session", 400)
        queue: asyncio.Queue[str | None] = asyncio.Queue(64)
        session.streams.add(queue)
        self._touch(sid, session)

        async def stream():
            try:
                yield ": connected\n\n"
                while True:
                    try:
                        line = await asyncio.wait_for(queue.get(), 15)
                    except TimeoutError:
                        line = ": ping\n\n"
                    if line is None:
                        break
                    yield line
            finally:
                session.streams.discard(queue)
                self._touch(sid, session)

        return StreamingResponse(
            stream(), media_type="text/event-stream", headers={"cache-control": "no-cache"}
        )

    @staticmethod
    async def envelope(request):
        if not hasattr(request, "_mcp_message"):
            request._mcp_message = strict_json(await request.body())
        return request._mcp_message

    async def handle(self, request, principal):
        h = request.headers
        sid = h.get("mcp-session-id")
        session = self.sessions.get(sid)
        if session and session.owner != principal.id:
            session = None
        if request.method != "POST":
            return self._channel(request, principal, sid, session)
        try:
            body = await self.envelope(request)
        except (ValueError, RecursionError):
            return error(None, -32700, "Parse error", 400)
        rid = _id(body)
        msg = body if isinstance(body, dict) else {}
        params = _params(msg)
        meta = _metadata(params)
        mv, version = meta.get(VERSION_KEY), h.get("mcp-protocol-version")
        modern = (version or (mv if isinstance(mv, str) else "")) >= CURRENT
        if not modern and sid and not session:
            return error(None, -32001, "Session not found", 404)
        if version and version not in self.g.versions:
            if modern:
                return error(
                    rid,
                    -32022,
                    "Unsupported protocol version",
                    400,
                    {"supported": self.g.versions, "requested": version},
                )
            return error(None, -32600, "Unsupported MCP-Protocol-Version: " + version, 400)
        if modern:
            if not version:
                return error(None, -32020, "MCP-Protocol-Version header is required", 400)
            if not isinstance(mv, str) or not isinstance(meta.get(CAPS_KEY), dict):
                return error(
                    rid,
                    -32602,
                    "Invalid params: missing protocol version or client capabilities",
                    400,
                )
            if not h.get("mcp-method") or version != mv or h.get("mcp-method") != msg.get("method"):
                return error(rid, -32020, "Protocol or method header mismatch", 400)
            key = {"tools/call": "name", "prompts/get": "name", "resources/read": "uri"}.get(
                h["mcp-method"]
            )
            if (
                key
                and key in params
                and (not h.get("mcp-name") or _decode(h["mcp-name"]) != params[key])
            ):
                return error(rid, -32020, "Mcp-Name header mismatch", 400)
        accept = ",".join(h.getlist("accept")) if "accept" in h else "application/json"
        sse, explicit = media(accept, "text/event-stream")
        rpc, _ = media(accept, "application/json")
        if not sse and not rpc:
            return error(
                rid, -32000, "Accept must allow application/json or text/event-stream", 406
            )
        as_stream = sse > rpc or (sse == rpc and explicit and "progressToken" in meta)
        if (
            as_stream
            and "progressToken" in meta
            and msg.get("method") == "tools/call"
            and "id" in msg
        ):
            return self._progress(body, principal, request, sid, modern, meta["progressToken"])
        if isinstance(body, list):
            active = version or (session.version if session else None)
            if version and session and session.version != version:
                return error(None, -32600, "Version does not match session", 400)
            if not body or (active and active >= "2025-06-18") or len(body) > 256:
                response = error(None, -32600, "Invalid or unsupported batch")
            else:
                responses = await asyncio.gather(
                    *(self._dispatch(v, principal, request, sid, modern) for v in body)
                )
                data = [json.loads(r.body) for r in responses if r.status_code != 202]
                response = JSONResponse(data) if data else Response(status_code=202)
        else:
            response = await self._dispatch(body, principal, request, sid, modern)
        response.headers["vary"] = merge_vary(response.headers.get("vary", ""), "Accept")
        if as_stream and response.body:
            obj = json.loads(response.body)
            headers = {
                k: v
                for k, v in response.headers.items()
                if k not in ("content-length", "content-type")
            }
            return Response(
                "".join(frame(x) for x in (obj if isinstance(obj, list) else [obj])),
                response.status_code,
                media_type="text/event-stream",
                headers={**headers, "cache-control": "no-cache"},
            )
        return response

    def _progress(self, body, principal, req, sid, modern, token):
        queue: asyncio.Queue[_Json | None] = asyncio.Queue(128)
        loop = asyncio.get_running_loop()

        def enqueue(payload):
            if not queue.full():
                queue.put_nowait(payload)

        def progress(value, total=None, message=None):
            fields = {"progressToken": token, "progress": value}
            if total is not None:
                fields["total"] = total
            if message:
                fields["message"] = message
            try:
                payload = json.loads(
                    dumps(
                        {"jsonrpc": "2.0", "method": "notifications/progress", "params": fields}
                    ).encode()
                )
            except (ValueError, TypeError, RecursionError, OverflowError):
                log.warning("Skipping non-JSON tool progress")
                return
            loop.call_soon_threadsafe(enqueue, payload)

        async def produce():
            try:
                response = await self._dispatch(body, principal, req, sid, modern, progress)
                if response.status_code != 202:
                    await queue.put(json.loads(response.body))
            except Exception:
                log.exception("MCP progress stream failed")
                await queue.put(json.loads(error(_id(body), -32603, "Internal error").body))
            finally:
                # The consumer may already be gone. Make room for the marker
                # without waiting for another read or dropping the final reply.
                if queue.full():
                    queue.get_nowait()
                queue.put_nowait(None)

        async def events():
            task = asyncio.create_task(produce())
            try:
                while (item := await queue.get()) is not None:
                    yield frame(item)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

        return StreamingResponse(
            events(),
            media_type="text/event-stream",
            headers={"cache-control": "no-cache", "vary": "Accept"},
        )

    async def _dispatch(self, body, principal, request, sid, modern, progress=no_progress):
        session = self.sessions.get(sid) if not modern else None
        if session:
            session.in_use += 1
            self._touch(sid, session)
        outcome = "error"
        try:
            reply = await self._message(body, principal, request, sid, modern, progress)
            if isinstance(reply, Response):
                if reply.status_code == 202:
                    outcome = "cancelled"
                return reply
            response = reply.response(_id(body), body["method"], modern, self.g.info)
            if self.g.mcp_analytics is not None:
                outcome = reply.outcome()
            return response
        except asyncio.CancelledError:
            if _cancelling():
                outcome = "cancelled"
                raise
            return error(_id(body), -32603, "Internal error")
        except Exception:
            log.exception("MCP response failed")
            return error(_id(body), -32603, "Internal error")
        finally:
            if session:
                session.in_use -= 1
                self._touch(sid, session)
            if self.g.mcp_analytics is not None and _id(body) is not None:
                self.g.mcp_analytics._observe(request, body, modern, outcome)

    async def _message(
        self,
        body: Any,
        principal: Principal,
        request: Request,
        sid: str | None,
        modern: bool,
        progress: Callable[..., None],
    ) -> _Result | Response:
        g, rid = self.g, _id(body)
        body = body if isinstance(body, dict) else {}
        method = body.get("method")
        params = _params(body)

        if method == "notifications/cancelled":
            target = params.get("requestId")
            if type(target) in (int, str, float):
                active = self.inflight.get((principal.id, None if modern else sid, target))
                if active and len(active) == 1:
                    next(iter(active.values())).canceled.set()
            return Response(status_code=202)
        notification = isinstance(method, str) and "id" not in body
        client_reply = (
            body.get("jsonrpc") == "2.0"
            and not isinstance(method, str)
            and body.keys() & {"result", "error"}
        )
        if notification or client_reply:
            return Response(status_code=202)
        if body.get("jsonrpc") != "2.0" or not isinstance(method, str):
            return error(rid, -32600, "Invalid Request")
        if not modern and method == "initialize":
            started = self._session(principal, params.get("protocolVersion"))
            if not started:
                return error(rid, -32000, "Maximum active sessions reached")
            key, version = started
            return _Result(
                {
                    "protocolVersion": version,
                    "serverInfo": g.info,
                    "capabilities": g.capabilities(),
                    "instructions": g.instructions,
                },
                session_id=key,
            )
        if not modern and method == "ping":
            return _Result({})
        if modern and method == "server/discover":
            return _Result(
                {
                    "supportedVersions": g.versions,
                    "capabilities": g.capabilities(),
                    "instructions": g.instructions,
                }
            )
        if method in ("tools/list", "resources/list", "prompts/list"):
            kind = method.partition("/")[0]
            return _Result({kind: g.visible(kind, principal)})
        action = {
            "tools/call": ("tool", "name"),
            "resources/read": ("resource", "uri"),
            "prompts/get": ("prompt", "name"),
        }.get(method)
        if not action:
            return error(rid, -32601, "Method not found: " + method)
        kind, field = action
        name = params.get(field)
        entry = g._entries[kind + "s"].get(name) if isinstance(name, str) else None
        if not entry or not principal.permits(entry.scopes):
            if entry and kind == "tool":
                await g.emit("tool_call", tool=name, agent=principal.name, ok=False)
            return error(rid, -32602, f"Unknown {kind}: {name}")
        # Scope checks precede argument validation for every registered operation.
        if kind != "tool":
            return await self._read(entry, kind, params, rid)

        caps = params["_meta"][CAPS_KEY] if modern else {}
        ctx = CallContext(
            g, principal, request, rid, progress, caps, meta=params.get("_meta") or {}
        )
        return await self._call_tool(entry, ctx, params, modern, sid)

    async def _read(self, entry: Entry, kind: str, params: _Json, rid) -> _Result | Response:
        try:
            if kind == "resource":
                return _Result(await self.g._call(entry.handler))

            supplied = params.get("arguments")
            if supplied is None:
                supplied = {}
            if not isinstance(supplied, dict):
                return error(rid, -32602, "Expected prompt arguments object")
            for arg in entry.info.get("arguments") or ():
                if arg.get("required") and supplied.get(arg["name"]) is None:
                    name = entry.info["name"]
                    return error(
                        rid, -32602, f"Missing required argument for {name}: {arg['name']}"
                    )
            return _Result(await self.g._call(entry.handler, supplied))
        except Exception as exc:
            log.exception("Resource or prompt handler failed")
            return error(rid, -32603, str(exc) if self.g.expose_errors else "Internal error")

    async def _call_tool(
        self, entry: Entry, ctx: CallContext, params: _Json, modern: bool, sid: str | None
    ) -> _Result | Response:
        name = entry.info["name"]
        rid = ctx.request_id
        args = params.get("arguments")
        if args is None:
            args = {}
        if not isinstance(args, dict):
            return error(
                rid,
                -32602,
                f"Invalid arguments for {name}: $: expected object, got {_argument_kind(args)}",
            )
        compact = False
        if entry.project and "responseMode" in args:
            args = dict(args)
            mode = args.pop("responseMode")
            if mode not in ("full", "compact"):
                return error(rid, -32602, 'responseMode must be "full" or "compact".')
            compact = mode == "compact"

        key = (ctx.principal.id, None if modern else sid, rid)
        call = _ToolCall(entry, ctx, params, args, modern=modern, compact=compact)
        value = await self._run_cancellable(call, key)
        if isinstance(value, Response):
            return value
        await self.g.emit(
            "tool_call",
            tool=name,
            agent=ctx.principal.name,
            ok=not value.get("isError") and not value.get("error"),
        )
        if err := value.get("error"):
            return error(rid, err["code"], err["message"], data=err.get("data"))
        if entry.info.get("outputSchema") and value.get("isError") and "structuredContent" in value:
            data = value.pop("structuredContent")
            value["_meta"] = {**_metadata(value), "io.github.bdbrown4.agentgate/errorData": data}
        return _Result(value)

    async def _run_cancellable(self, call: _ToolCall, key: tuple) -> _Json | Response:
        ctx = call.ctx
        name = call.entry.info["name"]
        loop = asyncio.get_running_loop()
        timeout = call.entry.info.get("timeoutMs", 30000)
        timer: asyncio.TimerHandle | None = None
        timed_out = False

        def expire() -> None:
            nonlocal timed_out
            timed_out = True
            ctx.canceled.set()

        # Validation and approval can be cancelled, but only execution consumes the tool timeout.
        def start_timer() -> None:
            nonlocal timer
            deadline = loop.time() + timeout / 1000
            ctx.deadline = deadline
            timer = loop.call_at(deadline, expire)

        task = asyncio.create_task(self._execute(call, start_timer))
        stop = asyncio.create_task(ctx.canceled.wait())
        group = self.inflight.setdefault(key, {})
        group[task] = ctx
        cancelled = False
        try:
            await asyncio.wait((task, stop), return_when=asyncio.FIRST_COMPLETED)
            if timed_out:
                value = failed(f"Tool timed out after {timeout}ms")
            elif ctx.canceled.is_set():
                cancelled = True
                return Response(status_code=202)
            else:
                return task.result()
        except asyncio.CancelledError:
            if _cancelling():
                cancelled = True
                ctx.canceled.set()
                raise
            # A handler may itself await a cancelled dependency. This is a
            # tool failure, not cancellation of the client's entire request.
            value = failed("Tool failed")
        except Exception as exc:
            log.exception("Tool %s failed", name)
            value = failed(str(exc) if self.g.expose_errors else "Tool failed")
        finally:
            if timer:
                timer.cancel()
            stop.cancel()
            if ctx.canceled.is_set() and not task.done():
                # Stop waiting immediately. Give cooperative handlers a short
                # opportunity to release resources before force cancellation.
                cancel = loop.call_later(0.25, task.cancel)
                task.add_done_callback(lambda _: cancel.cancel())
                # A host callback may suppress cancellation. Its late output
                # cannot answer this request or trigger a later pipeline stage.
                task.add_done_callback(lambda t: None if t.cancelled() else t.exception())
            if cancelled:
                self.g._retain(
                    self.g.emit(
                        "tool_call", tool=name, agent=ctx.principal.name, ok=False, cancelled=True
                    )
                )
            group.pop(task, None)
            if not group:
                self.inflight.pop(key, None)
        return value

    async def _execute(self, call: _ToolCall, start_timer: Callable[[], None]) -> _Json | Response:
        entry, ctx, args = call.entry, call.ctx, call.args
        g, info = self.g, entry.info
        name = info["name"]

        def refused():
            if ctx.canceled.is_set():
                return Response(status_code=202)
            if g._entries["tools"].get(name) is not entry:
                return error(ctx.request_id, -32602, f"Unknown tool: {name}")
            return None

        try:
            issue = None
            if entry.parse_input:
                args = await g._call(entry.parse_input, args)
                if not isinstance(args, dict):
                    raise TypeError("parse_input must return an object")
            else:
                issue = g.validator(entry.original_schema, args)
        except InputIssue as exc:
            issue = str(exc) or "Invalid input"
        except Exception as exc:
            log.exception("Input parser failed for %s", name)
            return error(ctx.request_id, -32603, str(exc) if g.expose_errors else "Internal error")
        if rejection := refused():
            return rejection
        if issue:
            return error(ctx.request_id, -32602, f"Invalid arguments for {name}: {issue}")
        if g.approvals:
            notice = await g.approvals.authorize(info, args, ctx, call.params, call.modern)
            if rejection := refused():
                return rejection
            if notice is not None:
                if g.mcp_analytics is not None and isinstance(notice, dict):
                    data = notice.get("structuredContent")
                    approval = data.get("approval") if isinstance(data, dict) else None
                    if isinstance(approval, dict) and approval.get("status") == "pending":
                        return _PendingApproval(notice)
                # The provider may reuse its notice on retry. Keep error projection
                # and protocol metadata local to this response.
                return notice.copy() if isinstance(notice, dict) else notice
        start_timer()
        hook = {"tool": info["name"], "args": args, "principal": ctx.principal}
        try:
            early = await g._call(g.before, hook) if g.before else None
        except Exception as exc:
            log.exception("Before-tool hook failed")
            return failed(str(exc) if g.expose_errors else "Hook failed")
        if rejection := refused():
            return rejection
        value = early if early is not None else await g._call(entry.handler, args, ctx)
        if ctx.canceled.is_set():
            return Response(status_code=202)
        if g.after:
            try:
                changed = await g._call(g.after, hook, value)
            except Exception as exc:
                log.exception("After-tool hook failed")
                return failed(str(exc) if g.expose_errors else "Hook failed")
            if changed is not None:
                value = changed
        if ctx.canceled.is_set():
            return Response(status_code=202)
        return self._tool_output(entry, value, call.compact)

    def _tool_output(self, entry: Entry, value: Any, compact: bool) -> _Json:
        g, info = self.g, entry.info
        wire = json.loads(dumps(value).encode())
        if not isinstance(wire, dict):
            raise TypeError("Tool result must be an object")
        if not wire.keys() & {"content", "error", "isError", "structuredContent"}:
            wire = {"content": [{"type": "text", "text": dumps(wire)}], "structuredContent": wire}
        schema = info.get("outputSchema")
        if not schema or wire.get("isError") or wire.get("error"):
            return wire
        data = wire.get("structuredContent")
        full = schema["anyOf"][0] if entry.project else schema

        def invalid(contract, payload):
            if not isinstance(payload, dict):
                return failed("Tool result did not match its output schema.")
            problem = (
                validate_json_schema(contract, payload, output=True)
                if g.validator is validate_json_schema
                else g.validator(contract, payload)
            )
            if (
                problem
                and g.validator is validate_json_schema
                and problem.endswith("exceeds the work limit")
            ):
                log.warning("Output validation work limit exceeded for %s", info["name"])
                return failed(
                    "Tool result withheld because output validation exceeded its work limit."
                )
            return failed("Tool result did not match its output schema.") if problem else None

        if failure := invalid(full, data):
            return failure
        if compact and entry.project:
            small = entry.project(data)
            if failure := invalid(schema["anyOf"][1], small):
                return failure
            wire.update(structuredContent=small, content=[{"type": "text", "text": dumps(small)}])
        return wire

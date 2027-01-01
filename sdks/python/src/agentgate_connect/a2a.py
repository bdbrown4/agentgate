"""A2A JSON-RPC adapter. Hosts handle 0.3 message shapes for either negotiated version."""

from __future__ import annotations

import asyncio
import logging
from collections import OrderedDict
from copy import deepcopy
from datetime import datetime, timezone
from weakref import WeakValueDictionary

from starlette.responses import StreamingResponse

from .gateway import CallContext
from .mcp import _id, error, result
from .schema import dumps

log = logging.getLogger("agentgate")
_V1 = {
    "SendMessage": "message/send",
    "SendStreamingMessage": "message/stream",
    "GetTask": "tasks/get",
    "CancelTask": "tasks/cancel",
}


class A2ARequestError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _read(message):
    data = deepcopy(message)
    data["role"] = {"ROLE_USER": "user", "ROLE_AGENT": "agent"}.get(
        data.get("role"), data.get("role")
    )
    parts = []
    for p in data["parts"]:
        if not isinstance(p, dict):
            raise A2ARequestError(-32602, "Invalid message part")
        meta = {"metadata": p["metadata"]} if p.get("metadata") is not None else {}
        if p.get("text") is not None or p.get("data") is not None:
            key = "text" if p.get("text") is not None else "data"
            parts.append({"kind": key, key: p[key], **meta})
        elif p.get("url") is not None or p.get("raw") is not None:
            file = {"uri": p["url"]} if p.get("url") is not None else {"bytes": p["raw"]}
            if p.get("filename") is not None:
                file["name"] = p["filename"]
            if p.get("mediaType") is not None:
                file["mimeType"] = p["mediaType"]
            parts.append({"kind": "file", "file": file, **meta})
        else:
            parts.append(p)
    for key in ("extensions", "referenceTaskIds"):
        if not data.get(key):
            data.pop(key, None)
    return {**data, "parts": parts}


def _translate(data):
    out = {k: v for k, v in data.items() if k != "kind"}
    if data.get("parts") is not None:
        out["parts"] = []
        for p in data["parts"]:
            key = p.get("kind")
            meta = {"metadata": p["metadata"]} if p.get("metadata") is not None else {}
            if key in ("text", "data"):
                out["parts"].append({key: p[key], **meta})
            elif key == "file":
                file = p["file"]
                part = (
                    {"url": file["uri"]} if file.get("uri") is not None else {"raw": file["bytes"]}
                )
                if file.get("name") is not None:
                    part["filename"] = file["name"]
                if file.get("mimeType") is not None:
                    part["mediaType"] = file["mimeType"]
                out["parts"].append({**part, **meta})
            else:
                out["parts"].append(p)
    if "role" in data:
        out["role"] = {"user": "ROLE_USER", "agent": "ROLE_AGENT"}.get(data["role"], data["role"])
    if data.get("status") is not None:
        status = dict(data["status"])
        state = status.get("state", "")
        if state in (
            "submitted",
            "working",
            "completed",
            "failed",
            "canceled",
            "input-required",
            "rejected",
            "auth-required",
        ):
            status["state"] = "TASK_STATE_" + state.upper().replace("-", "_")
        if status.get("message") is not None:
            status["message"] = _translate(status["message"])
        out["status"] = status
    for key in ("artifacts", "history"):
        if out.get(key) is not None:
            out[key] = [_translate(v) for v in out[key]]
    if out.get("artifact") is not None:
        out["artifact"] = _translate(out["artifact"])
        out.setdefault("append", False)
        out.setdefault("lastChunk", False)
    if data.get("kind") == "status-update":
        out.setdefault("final", False)
    return out


def a2a_reply_modes(accepted_output_modes=None):
    """Negotiate A2A text and data parts without running a handler."""
    modes = {m.split(";", 1)[0].strip().lower() for m in accepted_output_modes or ()}
    general = not modes or "*/*" in modes
    text = general or bool(modes & {"text/*", "text/plain"})
    data = general or bool(modes & {"application/*", "application/json"})
    return {"text": text, "data": data, "supported": text or data}


def a2a_reply_parts(value, accepted_output_modes=None):
    """Pass a public object or a safe error string. Data-only replies avoid duplicating JSON."""
    modes = a2a_reply_modes(accepted_output_modes)
    if isinstance(value, str):
        if modes["data"] and not modes["text"]:
            return [{"kind": "data", "data": {"error": value}}]
        return [{"kind": "text", "text": value}]
    if not modes["supported"]:
        return [{"kind": "text", "text": "Please request text/plain or application/json."}]
    parts = []
    if modes["text"]:
        parts.append({"kind": "text", "text": dumps(value)})
    if modes["data"]:
        parts.append({"kind": "data", "data": deepcopy(value)})
    return parts


def _major(req):
    return req.headers.get("a2a-version", "0").strip().partition(".")[0]


def _terminal(task):
    return (task.get("status") or {}).get("state") in (
        "completed",
        "canceled",
        "failed",
        "rejected",
    )


def _history(task, limit):
    if type(limit) is not int or task.get("history") is None:
        return task
    task = dict(task)
    if limit > 0:
        task["history"] = task["history"][-limit:]
    else:
        task.pop("history")
    return task


def _artifact(task, event):
    # Previously stored parts are immutable. Copy the list being replaced but
    # never deep-copy every artifact to append a single chunk.
    artifacts = list(task.get("artifacts") or ())
    item = deepcopy(event["artifact"])
    identifier = item.get("artifactId")
    for index, old in enumerate(artifacts):
        if identifier and old.get("artifactId") == identifier:
            if event.get("append") is True:
                parts = [*(old.get("parts") or ()), *(item.get("parts") or ())]
                item = {**old, **item, "parts": parts}
            artifacts[index] = item
            break
    else:
        artifacts.append(item)
    return {**task, "artifacts": artifacts}


class _EventStream(StreamingResponse):
    """One retained writer. A disconnected reader releases any backpressure."""

    def __init__(self, active):
        self._active = active
        self._frames: asyncio.Queue[str | None] = asyncio.Queue(maxsize=64)
        self._closed = asyncio.Event()
        super().__init__(
            self._read(), media_type="text/event-stream", headers={"cache-control": "no-cache"}
        )

    def _disconnect(self):
        self._closed.set()
        self._active.disconnect()
        # A single blocked put() can now finish. Later writes are dropped.
        while not self._frames.empty():
            self._frames.get_nowait()

    async def write(self, frame):
        if not self._closed.is_set():
            await self._frames.put(frame)

    async def _read(self):
        try:
            while (frame := await self._frames.get()) is not None:
                yield frame
        finally:
            self._disconnect()

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._disconnect()


class _Active:
    """A local handler can be attached to only one owner-checked task."""

    def __init__(self, registry, ctx):
        self.registry = registry
        self.ctx = ctx
        self.key = self.worker = self.snapshot = self.timer = None
        self.closed = False

    def bind(self, key):
        if self.key is not None and self.key != key:
            raise A2ARequestError(-32001, "Task not found")
        self.key = key
        self.registry.setdefault(key, set()).add(self)

    def cancel(self, snapshot):
        self.snapshot = snapshot
        self._stop()

    def disconnect(self):
        if not self.closed and self.key is None:
            self._stop()

    def _stop(self):
        self.ctx.canceled.set()
        if self.worker and not self.timer:
            # Let cooperative handlers close resources before stopping a
            # blocked await. Only the owned handler task is ever interrupted.
            self.timer = asyncio.get_running_loop().call_later(0.25, self.worker.cancel)

    def close(self):
        self.closed = True
        self.worker = None
        if self.timer:
            self.timer.cancel()
        if self.key is not None:
            group = self.registry[self.key]
            group.discard(self)
            if not group:
                del self.registry[self.key]


class StateTaskStore:
    """Persist task snapshots and ownership on a StateStore shared by all workers."""

    def __init__(self, store, ttl_seconds=None):
        self.store, self.ttl = store, ttl_seconds

    async def get(self, key):
        return await self.store.get("a2a:task:" + key)

    async def set(self, task):
        if not isinstance(task.get("id"), str) or not task["id"]:
            raise ValueError("Missing task id")
        await self.store.set("a2a:task:" + task["id"], task, self.ttl)

    async def _update(self, key, change):
        storage_key = "a2a:task:" + key
        for _ in range(128):
            previous = await self.store.get(storage_key)
            current = change(previous)
            if current is None:
                return previous, False
            if previous is None:
                saved = await self.store.add(storage_key, current, self.ttl)
            else:
                saved = await self.store.compare_and_set(storage_key, previous, current, self.ttl)
            if saved:
                return current, True
            await asyncio.sleep(0)
        raise RuntimeError("Concurrent A2A task updates did not settle")


class MemoryTaskStore:
    def __init__(self, limit=1000):
        self.values = OrderedDict()
        self.limit = limit

    async def get(self, key):
        return deepcopy(self.values.get(key))

    async def set(self, task):
        self._save(deepcopy(task))

    async def _update(self, key, change):
        # No await until the change commits. Only gateway-owned snapshots
        # cross this boundary. Public reads and writes always isolate callers.
        previous = self.values.get(key)
        current = change(previous)
        if current is None:
            return previous, False
        self._save(current)
        return current, True

    def _save(self, task):
        self.values[task["id"]] = task
        self.values.move_to_end(task["id"])
        while len(self.values) > self.limit:
            self.values.popitem(last=False)


class A2AServer:
    def __init__(self, g, options):
        self.g, self.options = g, dict(options)
        self.store = options.get("store") or MemoryTaskStore()
        self.inflight = {}
        self.delegated = False
        self._locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()

    @staticmethod
    def modern(req):
        return _major(req) == "1"

    def card(self, modern=False):
        g, opts = self.g, self.options
        url = g.absolute("/a2a")
        modes = ["text/plain", "application/json"]
        skills = g.provider("skills").list()
        for skill in skills:
            if skill.get("tags") is None:
                skill["tags"] = []
        card = {
            "name": g.name,
            "description": g.description or f"{g.name} agent endpoint.",
            "version": opts.get("version", "1.0.0"),
            "capabilities": {"streaming": True, "pushNotifications": False},
            "skills": skills,
            "defaultInputModes": modes,
            "defaultOutputModes": modes,
        }
        if "provider" in opts:
            card["provider"] = opts["provider"]
        if "documentation_url" in opts:
            card["documentationUrl"] = opts["documentation_url"]
        security = "securityRequirements" if modern else "security"
        if g.keys and modern:
            card["securitySchemes"] = {
                "apiKey": {"apiKeySecurityScheme": {"name": "X-API-Key", "location": "header"}},
                "bearer": {"httpAuthSecurityScheme": {"scheme": "bearer"}},
            }
            card[security] = [
                {"schemes": {scheme: {"list": []}}} for scheme in ("apiKey", "bearer")
            ]
        elif g.keys:
            card["securitySchemes"] = {
                "apiKey": {
                    "type": "apiKey",
                    "in": "header",
                    "name": "Authorization",
                    "description": "Bearer <api key>",
                },
                "bearer": {"type": "http", "scheme": "bearer"},
            }
            card[security] = [{"apiKey": []}, {"bearer": []}]
        elif opts.get("public") and not (g.required or opts.get("scopes")):
            card["securitySchemes"] = {}
            card[security] = []
        if modern:
            card["supportedInterfaces"] = [
                {"url": url, "protocolBinding": "JSONRPC", "protocolVersion": v}
                for v in ("1.0", "0.3")
            ]
            for skill in skills:
                for key in ("examples", "inputModes", "outputModes", "securityRequirements"):
                    skill.setdefault(key, [])
        else:
            card.update(protocolVersion="0.3.0", url=url)
        return card

    def _lock(self, tid):
        # Weak references keep inactive task ids out of the lock table.
        return self._locks.setdefault(tid, asyncio.Lock())

    async def _update(self, tid, change):
        if type(self.store) in (StateTaskStore, MemoryTaskStore):
            return await self.store._update(tid, change)
        # Original custom stores keep their get/set contract. The per-id
        # lock protects them on this gateway. Use StateTaskStore for replicas.
        previous = await self.store.get(tid)
        current = change(previous)
        if current is None:
            return previous, False
        await self.store.set(current)
        return current, True

    def _owns(self, task, principal):
        meta = task.get("metadata") or {}
        if meta.get("tenant") != principal.tenant:
            return False
        hook = self.options.get("task_owner")
        owner = hook(deepcopy(task)) if hook else meta.get("owner")
        if principal.anonymous:
            return owner in (None, "anon", "anonymous") or str(owner).startswith("anon:")
        return owner == principal.id

    async def _persist(self, value, principal, active=None):
        kind = value.get("kind")
        tid = value.get("id" if kind == "task" else "taskId")
        if (
            kind not in ("task", "status-update", "artifact-update")
            or not isinstance(tid, str)
            or not tid
        ):
            return None

        def change(task):
            if task:
                if not self._owns(task, principal):
                    raise A2ARequestError(-32001, "Task not found")
                if _terminal(task):
                    return None
            if kind == "task":
                saved = deepcopy(value)
                prior = (task or {}).get("metadata") or {}
                meta = {
                    **prior,
                    **(saved.get("metadata") or {}),
                    "owner": prior.get("owner", principal.id),
                }
                if principal.tenant is None:
                    meta.pop("tenant", None)
                else:
                    meta["tenant"] = principal.tenant
                return {**saved, "metadata": meta}
            if not task:
                return None
            if active:
                active.bind(tid)
            if kind == "status-update":
                return {**task, "status": deepcopy(value["status"])}
            return _artifact(task, value)

        async with self._lock(tid):
            if active and kind == "task":
                active.bind(tid)
            stored, updated = await self._update(tid, change)
            # A different worker may already have committed cancellation.
            return stored if not updated and stored and _terminal(stored) else None

    def _public_error(self, exc):
        if isinstance(exc, A2ARequestError):
            return {"code": exc.code, "message": str(exc)}
        log.exception("A2A handler failed")
        return {"code": -32603, "message": str(exc) if self.g.expose_errors else "Internal error"}

    async def _task(self, method, params, ctx):
        tid = params.get("id")
        if not isinstance(tid, str) or not tid:
            raise A2ARequestError(-32602, "Invalid params: id is required")
        cancel = method == "tasks/cancel"
        if cancel:
            async with self._lock(tid):
                return await self._lookup(tid, ctx, True)
        return _history(await self._lookup(tid, ctx, False), params.get("historyLength"))

    async def _lookup(self, tid, ctx, cancel):
        task = await self.store.get(tid)
        missing = A2ARequestError(-32001, "Task not found")
        if task and not self._owns(task, ctx.principal):
            raise missing
        # Cached terminal state remains immutable. Recheck delegated read
        # access before returning it, even if the operator changed sources.
        finished = task and _terminal(task)
        custom = self.options.get("on_cancel_task" if cancel and not finished else "on_get_task")
        if tid.startswith("agf-task-") and (not self.delegated or not custom):
            raise missing
        remote = None
        if custom:
            value = await self.g._call(custom, tid, ctx)
            if value is NotImplemented and tid.startswith("agf-task-"):
                raise missing
            if value is not NotImplemented:
                if not value or value.get("id") != tid:
                    raise missing
                meta = value.get("metadata") or {}
                bound = (
                    task
                    and "owner" not in meta
                    and "tenant" not in meta
                    and not self.options.get("task_owner")
                )
                if not (bound or self._owns(value, ctx.principal)):
                    raise missing
                if finished:
                    if cancel:
                        raise A2ARequestError(-32002, "Task cannot be canceled")
                    return task
                if not cancel or (value.get("status") or {}).get("state") != "canceled":
                    return value
                remote = value
        if not cancel:
            if not task:
                raise missing
            return task

        def canceled(previous):
            if not previous:
                if remote and self._owns(remote, ctx.principal):
                    return deepcopy(remote)
                raise missing
            if not self._owns(previous, ctx.principal):
                raise missing
            if _terminal(previous):
                raise A2ARequestError(-32002, "Task cannot be canceled")
            status = (
                deepcopy(remote["status"])
                if remote
                else {
                    **(previous.get("status") or {}),
                    "state": "canceled",
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                }
            )
            return {**previous, "status": status}

        snapshot, _ = await self._update(tid, canceled)
        # Signal only after the canceled snapshot has committed.
        for active in self.inflight.get(tid, ()):
            if self._owns(snapshot, active.ctx.principal):
                active.cancel(snapshot)
        return snapshot

    async def _message(self, active, handler, message, stream, modern, limit):
        ctx = active.ctx
        rid = ctx.request_id
        active.worker = asyncio.current_task()

        async def reply(value):
            if value.get("kind") == "task":
                value = _history(value, limit)
            if modern:
                keys = {
                    "task": "task",
                    "status-update": "statusUpdate",
                    "artifact-update": "artifactUpdate",
                }
                value = {keys.get(value.get("kind"), "message"): _translate(value)}
            if stream is None:
                return result(rid, value)
            frame = {"jsonrpc": "2.0", "id": rid, "result": value}
            await stream.write("data: " + dumps(frame) + "\n\n")

        try:
            response = None
            if not ctx.canceled.is_set():
                value = await self.g._call(handler, message, ctx)
                await self.g.emit("a2a_message", agent=ctx.principal.name, ok=True)
                if hasattr(value, "__aiter__"):
                    try:
                        async for event in value:
                            if ctx.canceled.is_set():
                                break
                            terminal = await self._persist(event, ctx.principal, active)
                            if active.snapshot is not None:
                                break
                            response = await reply(terminal if terminal is not None else event)
                            if terminal is not None:
                                break
                    finally:
                        if hasattr(value, "aclose"):
                            await value.aclose()
                elif not ctx.canceled.is_set():
                    terminal = await self._persist(value, ctx.principal, active)
                    if active.snapshot is None:
                        response = await reply(terminal if terminal is not None else value)
            if active.snapshot is None:
                if stream is None and response is None:
                    raise ValueError("A2A handler returned no response")
                return response
        except (Exception, asyncio.CancelledError):
            if active.snapshot is None:
                raise
        finally:
            active.close()
        return await reply(active.snapshot)

    async def _stream(self, active, handler, message, stream, modern, limit):
        try:
            await self._message(active, handler, message, stream, modern, limit)
        except Exception as exc:
            frame = {
                "jsonrpc": "2.0",
                "id": active.ctx.request_id,
                "error": self._public_error(exc),
            }
            await stream.write("data: " + dumps(frame) + "\n\n")
        finally:
            await stream.write(None)

    async def handle(self, req, principal):
        try:
            body = await req.json()
            dumps(body)
        except (ValueError, RecursionError):
            return error(None, -32700, "Parse error")
        rid = _id(body)
        if (
            not isinstance(body, dict)
            or body.get("jsonrpc") != "2.0"
            or not isinstance(body.get("method"), str)
        ):
            return error(rid, -32600, "Invalid Request")
        if _major(req) not in ("0", "1"):
            return error(rid, -32009, "Unsupported A2A version")
        modern = self.modern(req)
        method: str = body["method"]
        if modern:
            method = _V1.get(method, method)
        params = body.get("params") or {}
        if not isinstance(params, dict):
            return error(rid, -32602, "Invalid params")
        ctx = CallContext(self.g, principal, req, rid)
        allowed = principal.permits(self.options.get("scopes", []))

        try:
            if method in ("tasks/get", "tasks/cancel"):
                if not allowed:
                    return error(rid, -32001, "Task not found")
                task = await self._task(method, params, ctx)
                return result(rid, _translate(task) if modern else task)
            if method not in ("message/send", "message/stream"):
                return error(rid, -32601, "Method not found: " + method)
            incoming = params.get("message")
            requested = incoming.get("taskId") if isinstance(incoming, dict) else None
            if (
                isinstance(requested, str)
                and requested.startswith("agf-task-")
                and not self.delegated
            ):
                return error(rid, -32001, "Task not found")
            handler = self.options.get("on_message")
            if not handler:
                return error(rid, -32004, "Method not supported: " + method)
            if not allowed:
                return error(rid, -32600, "Insufficient scope for " + method)
            message = incoming
            if not isinstance(message, dict) or not isinstance(message.get("parts"), list):
                return error(rid, -32602, "Invalid params: message.parts is required")
            config = params.get("configuration", {})
            if modern and config is None:
                config = {}
            if not isinstance(config, dict):
                return error(rid, -32602, "Invalid configuration")
            modes = config.get("acceptedOutputModes")
            if (
                "acceptedOutputModes" in config
                and not (modern and modes is None)
                and (
                    not isinstance(modes, list)
                    or any(not isinstance(v, str) or not v.strip() for v in modes)
                )
            ):
                return error(rid, -32602, "Invalid acceptedOutputModes")
            ctx.accepted_output_modes = modes
            limit = config.get("historyLength")
            if modern:
                message = _read(message)
            tid = message.get("taskId")
            active = _Active(self.inflight, ctx)
            if tid is not None:
                if not isinstance(tid, str) or not tid:
                    return error(rid, -32001, "Task not found")
                async with self._lock(tid):
                    # Includes delegated task lookups, not just this worker's cache.
                    cached = await self._lookup(tid, ctx, False)
                    if _terminal(cached):
                        return error(rid, -32004, "Task is already terminal")
                    active.bind(tid)
            # Disconnect stops delivery, never the accepted task. Explicit
            # tasks/cancel independently interrupts all local continuations.
            if method == "message/stream":
                stream = _EventStream(active)
                self.g._retain(self._stream(active, handler, message, stream, modern, limit))
                return stream
            return await self.g._finish_write(
                self._message(active, handler, message, None, modern, limit)
            )
        except Exception as exc:
            err = self._public_error(exc)
            return error(rid, err["code"], err["message"])

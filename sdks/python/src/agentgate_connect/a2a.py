"""A2A JSON-RPC adapter. Hosts handle 0.3 message shapes for either negotiated version."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from copy import deepcopy
from datetime import datetime, timezone
import logging
import re

from starlette.responses import StreamingResponse

from .gateway import CallContext, invoke
from .mcp import error, result, _id
from .schema import dumps

log = logging.getLogger("agentgate")
_V1 = {"SendMessage": "message/send", "SendStreamingMessage": "message/stream",
       "GetTask": "tasks/get", "CancelTask": "tasks/cancel"}


class A2ARequestError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _read(message):
    data = deepcopy(message)
    data["role"] = {"ROLE_USER": "user", "ROLE_AGENT": "agent"}.get(data.get("role"), data.get("role"))
    parts = []
    for p in data["parts"]:
        if not isinstance(p, dict):
            raise A2ARequestError(-32602, "Invalid message part")
        if "text" in p or "data" in p:
            key = "text" if "text" in p else "data"
            parts.append({"kind": key, key: p[key]})
        elif "url" in p or "raw" in p:
            file = {"uri": p["url"]} if "url" in p else {"bytes": p["raw"]}
            parts.append({"kind": "file", "file": file})
        else:
            parts.append(p)
    for key in ("extensions", "referenceTaskIds"):
        if not data.get(key):
            data.pop(key, None)
    return {**data, "parts": parts}


def _translate(data):
    out = {k: v for k, v in data.items() if k != "kind"}
    if "parts" in data:
        out["parts"] = []
        for p in data["parts"]:
            key = p.get("kind")
            if key in ("text", "data"):
                out["parts"].append({key: p[key]})
            elif key == "file" and "uri" in p["file"]:
                out["parts"].append({"url": p["file"]["uri"]})
            elif key == "file" and "bytes" in p["file"]:
                out["parts"].append({"raw": p["file"]["bytes"]})
            else:
                out["parts"].append(p)
    if "role" in data:
        out["role"] = {"user": "ROLE_USER", "agent": "ROLE_AGENT"}.get(data["role"], data["role"])
    if "status" in data:
        status = dict(data["status"])
        state = status.get("state", "")
        if state in ("submitted", "working", "completed", "failed", "canceled", "input-required", "rejected", "auth-required"):
            status["state"] = "TASK_STATE_" + state.upper().replace("-", "_")
        if "message" in status:
            status["message"] = _translate(status["message"])
        out["status"] = status
    for key in ("artifacts", "history"):
        if key in out:
            out[key] = [_translate(v) for v in out[key]]
    if "artifact" in out:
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


class MemoryTaskStore:
    def __init__(self, limit=1000):
        self.values = OrderedDict()
        self.limit = limit

    async def get(self, key):
        return deepcopy(self.values.get(key))

    async def set(self, task):
        self.values[task["id"]] = deepcopy(task)
        self.values.move_to_end(task["id"])
        while len(self.values) > self.limit:
            self.values.popitem(last=False)


class A2AServer:
    def __init__(self, g, options):
        self.g, self.options = g, dict(options)
        self.store = options.get("store") or MemoryTaskStore()
        self.inflight = {}
        self.lock = asyncio.Lock()

    @staticmethod
    def modern(req):
        return bool(re.match(r"0*[1-9]", req.headers.get("a2a-version", "").strip()))

    def card(self, modern=False):
        g, opts = self.g, self.options
        url = g.absolute("/a2a")
        modes = ["text/plain", "application/json"]
        skills = g.provider("skills").list()
        for skill in skills:
            if skill.get("tags") is None:
                skill["tags"] = []
        card = {"name": g.name, "description": g.description or f"{g.name} agent endpoint.", "version": opts.get("version", "1.0.0"),
                "capabilities": {"streaming": True, "pushNotifications": False}, "skills": skills,
                "defaultInputModes": modes, "defaultOutputModes": modes}
        if "provider" in opts:
            card["provider"] = opts["provider"]
        if "documentation_url" in opts:
            card["documentationUrl"] = opts["documentation_url"]
        security = "securityRequirements" if modern else "security"
        if g.keys:
            api_key = {"type": "apiKey", "in": "header", "name": "X-API-Key" if modern else "Authorization"}
            if not modern:
                api_key["description"] = "Bearer <api key>"
            card["securitySchemes"] = {"apiKey": api_key, "bearer": {"type": "http", "scheme": "bearer"}}
            card[security] = [{"apiKey": []}, {"bearer": []}]
        elif opts.get("public") and not (g.required or opts.get("scopes")):
            card["securitySchemes"] = {}
            card[security] = []
        if modern:
            card["supportedInterfaces"] = [{"url": url, "protocolBinding": "JSONRPC", "protocolVersion": v}
                                           for v in ("1.0", "0.3")]
            for skill in skills:
                for key in ("examples", "inputModes", "outputModes", "securityRequirements"):
                    skill.setdefault(key, [])
        else:
            card.update(protocolVersion="0.3.0", url=url)
        return card

    def _owns(self, task, principal):
        hook = self.options.get("task_owner")
        owner = hook(task) if hook else task.get("metadata", {}).get("owner")
        if principal.anonymous:
            return owner in (None, "anon", "anonymous") or str(owner).startswith("anon:")
        return owner == principal.id

    async def _persist(self, value, principal):
        kind = value.get("kind")
        tid = value.get("id" if kind == "task" else "taskId")
        if kind not in ("task", "status-update", "artifact-update") or not isinstance(tid, str):
            return
        async with self.lock:
            task = await self.store.get(tid)
            if task and not self._owns(task, principal):
                raise A2ARequestError(-32001, "Task not found")
            if kind == "task":
                meta = (task or {}).get("metadata", {})
                await self.store.set({**value, "metadata": {**meta, **value.get("metadata", {}),
                                                             "owner": meta.get("owner", principal.id)}})
            elif task:
                if kind == "status-update":
                    task["status"] = value["status"]
                else:
                    task.setdefault("artifacts", []).append(value["artifact"])
                await self.store.set(task)

    def _public_error(self, exc):
        if isinstance(exc, A2ARequestError):
            return {"code": exc.code, "message": str(exc)}
        log.exception("A2A handler failed")
        return {"code": -32603, "message": str(exc) if self.g.expose_errors else "Internal error"}

    async def _task(self, method, params, ctx):
        tid = params.get("id")
        if not isinstance(tid, str):
            raise A2ARequestError(-32602, "Invalid params: id is required")
        cancel = method == "tasks/cancel"
        task = await self.store.get(tid)
        missing = A2ARequestError(-32001, "Task not found: " + tid)
        if task and not self._owns(task, ctx.principal):
            raise missing
        custom = self.options.get("on_cancel_task" if cancel else "on_get_task")
        if custom:
            value = await invoke(custom, tid, ctx)
            if value is not NotImplemented:
                if not value or not (self._owns(value, ctx.principal) or task and value.get("id") == tid
                                     and "owner" not in value.get("metadata", {}) and not self.options.get("task_owner")):
                    raise missing
                if cancel and tid in self.inflight:
                    self.inflight[tid].set()
                return value
        if not task:
            raise missing
        if cancel:
            async with self.lock:
                task = await self.store.get(tid)
                if not task or not self._owns(task, ctx.principal):
                    raise missing
                if task["status"]["state"] in ("completed", "canceled", "failed", "rejected"):
                    raise A2ARequestError(-32002, "Task cannot be canceled")
                if tid in self.inflight:
                    self.inflight[tid].set()
                task["status"].update(state="canceled", timestamp=datetime.now(timezone.utc).isoformat())
                await self.store.set(task)
        limit = params.get("historyLength")
        if isinstance(limit, int) and "history" in task and not cancel:
            if limit > 0:
                task["history"] = task["history"][-limit:]
            else:
                task.pop("history")
        return task

    async def handle(self, req, principal):
        try:
            body = await req.json()
            dumps(body)
        except (ValueError, RecursionError):
            return error(None, -32700, "Parse error")
        rid = _id(body)
        if not isinstance(body, dict) or body.get("jsonrpc") != "2.0" or not isinstance(body.get("method"), str):
            return error(rid, -32600, "Invalid Request")
        modern = self.modern(req)
        method = _V1.get(body["method"], body["method"]) if modern else body["method"]
        params = body.get("params") or {}
        if not isinstance(params, dict):
            return error(rid, -32602, "Invalid params")
        ctx = CallContext(self.g, principal, req, rid)
        tid, streaming = None, False

        def convert(value):
            if not modern:
                return value
            key = {"task": "task", "status-update": "statusUpdate", "artifact-update": "artifactUpdate"}
            return {key.get(value.get("kind"), "message"): _translate(value)}

        async def events(value):
            if hasattr(value, "__aiter__"):
                async for event in value:
                    yield event
            else:
                yield value

        async def stream(value):
            try:
                async for event in events(value):
                    if ctx.canceled.is_set():
                        break
                    await self._persist(event, principal)
                    yield "data: " + dumps({"jsonrpc": "2.0", "id": rid, "result": convert(event)}) + "\n\n"
            except Exception as exc:
                yield "data: " + dumps({"jsonrpc": "2.0", "id": rid, "error": self._public_error(exc)}) + "\n\n"
            finally:
                ctx.canceled.set()
                if tid and self.inflight.get(tid) is ctx.canceled:
                    self.inflight.pop(tid)

        try:
            if method in ("tasks/get", "tasks/cancel"):
                task = await self._task(method, params, ctx)
                return result(rid, _translate(task) if modern else task)
            if method not in ("message/send", "message/stream"):
                return error(rid, -32601, "Method not found: " + method)
            handler = self.options.get("on_message")
            if not handler:
                return error(rid, -32004, "Method not supported: " + method)
            if not principal.permits(self.options.get("scopes", [])):
                return error(rid, -32600, "Insufficient scope for " + method)
            message = params.get("message")
            if not isinstance(message, dict) or not isinstance(message.get("parts"), list):
                return error(rid, -32602, "Invalid params: message.parts is required")
            config = params.get("configuration", {})
            if modern and config is None:
                config = {}
            if not isinstance(config, dict):
                return error(rid, -32602, "Invalid configuration")
            modes = config.get("acceptedOutputModes")
            if ("acceptedOutputModes" in config and not (modern and modes is None)
                    and (not isinstance(modes, list) or any(not isinstance(v, str) or not v.strip() for v in modes))):
                return error(rid, -32602, "Invalid acceptedOutputModes")
            ctx.accepted_output_modes = modes
            tid = message.get("taskId")
            if tid is not None and not isinstance(tid, str):
                return error(rid, -32602, "Invalid task id")
            if tid:
                cached = await self.store.get(tid)
                if cached and not self._owns(cached, principal):
                    return error(rid, -32001, "Task not found: " + tid)
                self.inflight[tid] = ctx.canceled
            value = await invoke(handler, _read(message) if modern else message, ctx)
            await self.g.emit("a2a_message", agent=principal.name, ok=True)
            if method == "message/stream":
                streaming = True
                return StreamingResponse(stream(value), media_type="text/event-stream", headers={"cache-control": "no-cache"})
            await self._persist(value, principal)
            return result(rid, convert(value))
        except Exception as exc:
            err = self._public_error(exc)
            return error(rid, err["code"], err["message"])
        finally:
            if not streaming and isinstance(tid, str) and self.inflight.get(tid) is ctx.canceled:
                self.inflight.pop(tid)

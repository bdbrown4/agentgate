"""Delegate explicit skills and translate opaque, owner-bound task and context handles."""

from __future__ import annotations

from uuid import uuid4

from ._federation_http import endpoint
from .a2a import A2ARequestError, _read, _translate
from .federation_inventory import _contract, _json, _require, _version
from .gateway import ConfigurationError, invoke
from .guides import clean_metadata
from .state import MemoryStore

_SELECT = "agentgate.skill"
_TASK = "agf-task-"
_CONTEXT = "agf-context-"
_STATES = (
    "submitted",
    "working",
    "completed",
    "failed",
    "canceled",
    "input-required",
    "rejected",
    "auth-required",
    "unknown",
)


async def discover(s):
    try:
        card, _ = await s.exchange("card", headers={"a2a-version": s.version})
        _require(isinstance(card.get("skills"), list))
        items = []
        for key in s.selection:
            (raw,) = [k for k in card["skills"] if isinstance(k, dict) and k.get("id") == key]
            _require(isinstance(raw.get("name"), str) and isinstance(raw.get("description"), str))
            selector = s.namespace + "__" + key
            tags = raw.get("tags")
            if not isinstance(tags, list):
                tags = []
            items.append(
                {
                    "id": selector,
                    "name": clean_metadata(raw["name"], 256) or selector,
                    "description": 'Set message.metadata["agentgate.skill"] to '
                    + _json(selector)
                    + ". "
                    + clean_metadata(raw["description"]),
                    "tags": [
                        v
                        for tag in tags[:32]
                        if isinstance(tag, str) and (v := clean_metadata(tag, 128))
                    ],
                }
            )
        interfaces = card.get("supportedInterfaces", [])
        advertised = isinstance(interfaces, list) and any(
            isinstance(entry, dict)
            and entry.get("protocolBinding") == "JSONRPC"
            and entry.get("url") == s.url
            and entry.get("protocolVersion") == s.version
            for entry in interfaces
        )
        s.update(
            **_version(
                s.version if advertised else card.get("protocolVersion"), card.get("version")
            ),
            contractFingerprint=_contract(items),
        )
        return items
    except Exception:
        s.update(status="failed")
        raise RuntimeError("Federation discovery failed for " + s.namespace) from None


def _missing():
    return A2ARequestError(-32001, "Task or context not found.")


def _same_endpoint(stored, source):
    # New records are canonical. Older workers could persist an origin
    # without its trailing slash or leave an explicit default port in it.
    if stored == source.url:
        return True
    try:
        return endpoint(stored, source.loopback)[0] == source.url
    except ConfigurationError:
        return False


def _reply(value, modern, tid, cid):
    data = _read(value) if modern else value
    _require(
        data.get("role") in ("agent", "user")
        and isinstance(data.get("parts"), list)
        and data["parts"]
        and all(isinstance(part.get("kind"), str) for part in data["parts"])
        and (data.get("messageId") is None or isinstance(data["messageId"], str))
    )
    item = {
        "kind": "message",
        "role": data["role"],
        "parts": data["parts"],
        "messageId": data.get("messageId") or str(uuid4()),
    }
    if tid:
        item["taskId"] = tid
    if cid:
        item["contextId"] = cid
    return item


def _task(raw, modern, tid, cid):
    state = raw["status"]["state"]
    if modern:
        state = state.removeprefix("TASK_STATE_").lower().replace("_", "-")
    _require(state in _STATES)
    result = {"kind": "task", "id": tid, "status": {"state": state}}
    if cid:
        result["contextId"] = cid
    if raw["status"].get("timestamp"):
        result["status"]["timestamp"] = raw["status"]["timestamp"]
    if raw["status"].get("message"):
        result["status"]["message"] = _reply(raw["status"]["message"], modern, tid, cid)
    if raw.get("history") is not None:
        _require(isinstance(raw["history"], list))
        result["history"] = [_reply(v, modern, tid, cid) for v in raw["history"]]
    if raw.get("artifacts") is not None:
        _require(isinstance(raw["artifacts"], list))
        result["artifacts"] = []
        for item in raw["artifacts"]:
            art = {
                k: item[k]
                for k in ("artifactId", "name", "description", "parts")
                if item.get(k) is not None
            }
            if modern:
                art["parts"] = _read(art)["parts"]
            result["artifacts"].append(art)
    return result


def install(g, sources, sets):
    local = dict(g.a2a.options)
    state = g.state if g.state is not None else MemoryStore()
    prefix = "federation:a2a:" + g.absolute("/a2a") + ":"
    routes = {}
    for source, items in zip(sources, sets, strict=True):
        for skill in items:
            _require(skill["id"] not in routes)
            routes[skill["id"]] = source
            if source.access.get("public"):
                g.skill(skill, _owner="federation:" + source.namespace)

    async def resolve(ctx, ident):
        principal = ctx.principal
        row = await state.get(prefix + ident)
        src = routes.get(row.get("selector")) if isinstance(row, dict) else None
        if (
            not src
            or not _same_endpoint(row.get("endpoint"), src)
            or "owner" not in row
            or row["owner"] != (None if principal.anonymous else principal.id)
            or row.get("tenant") != principal.tenant
            or not principal.permits(src.access.get("scopes", []))
            or not principal.permits(local.get("scopes", []))
        ):
            raise _missing()
        return row

    async def delegate(ctx, selector, binding, tid=None, message=None, cancel=False):
        source = routes[selector]
        modern = source.version == "1.0"
        if message:
            method = "SendMessage" if modern else "message/send"
            params = {"message": _translate(message) if modern else message}
            if ctx.accepted_output_modes is not None:
                params["configuration"] = {"acceptedOutputModes": ctx.accepted_output_modes}
        else:
            method = (
                ("CancelTask" if cancel else "GetTask")
                if modern
                else ("tasks/cancel" if cancel else "tasks/get")
            )
            params = {"id": binding["taskId"]}
        try:
            result, _ = await source.exchange(method, params, {"a2a-version": source.version})
            if modern and message:
                is_msg = result.get("message") is not None
                _require((result.get("task") is not None) != is_msg)
                raw = result["message" if is_msg else "task"]
            else:
                raw = result
                is_msg = bool(message and raw.get("kind") == "message")
            _require(
                (raw.get("contextId") is None or isinstance(raw["contextId"], str))
                and not (
                    binding.get("contextId")
                    and raw.get("contextId")
                    and raw["contextId"] != binding["contextId"]
                )
            )
            remote = raw.get("contextId") or binding.get("contextId")
            cid = binding.get("localContext") or (_CONTEXT + str(uuid4()) if remote else None)
            p = ctx.principal
            base = {
                "selector": selector,
                "endpoint": source.url,
                "owner": None if p.anonymous else p.id,
            }
            if p.tenant is not None:
                base["tenant"] = p.tenant
            if remote:
                base.update(contextId=remote, localContext=cid)
            if is_msg:
                _require(not raw.get("taskId") or raw["taskId"] == binding.get("taskId"))
                reply = _reply(raw, modern, tid, cid)
                _require(reply["role"] == "agent")
                remote_id = binding.get("taskId")
            else:
                _require(
                    (modern or raw.get("kind") == "task")
                    and isinstance(raw["id"], str)
                    and raw["id"]
                    and (not binding.get("taskId") or binding["taskId"] == raw["id"])
                )
                tid = tid or _TASK + str(uuid4())
                remote_id = raw["id"]
                reply = _task(raw, modern, tid, cid)
                # The upstream cannot select the owner. Bind the local
                # identity even on replicas without a cached task snapshot.
                meta = {} if p.anonymous else {"owner": p.id}
                if p.tenant is not None:
                    meta["tenant"] = p.tenant
                if meta:
                    reply["metadata"] = meta
            if cid:
                await state.set(prefix + cid, base, 86400)
            if tid and remote_id:
                await state.set(prefix + tid, dict(base, taskId=remote_id), 86400)
            return reply
        except Exception:
            raise A2ARequestError(
                -32603, "The remote agent could not complete this request."
            ) from None

    async def task(tid, ctx, cancel):
        if not tid.startswith(_TASK):
            original = local.get("on_cancel_task" if cancel else "on_get_task")
            return await invoke(original, tid, ctx) if original else NotImplemented
        binding = await resolve(ctx, tid)
        if not binding.get("taskId"):
            raise _missing()
        return await delegate(ctx, binding["selector"], binding, tid, cancel=cancel)

    async def message(data, ctx):
        metadata = dict(data["metadata"]) if isinstance(data.get("metadata"), dict) else {}
        tid, cid = data.get("taskId"), data.get("contextId")
        task = isinstance(tid, str) and tid.startswith(_TASK)
        context = isinstance(cid, str) and cid.startswith(_CONTEXT)
        if _SELECT not in metadata and not task and not context:
            if local.get("on_message"):
                return await invoke(local["on_message"], data, ctx)
            raise A2ARequestError(-32004, "Select a federated agent skill.")
        binding = await resolve(ctx, tid if task else cid) if task or context else {}
        selector = metadata.pop(_SELECT, binding.get("selector"))
        if (
            not isinstance(selector, str)
            or selector not in routes
            or binding
            and binding["selector"] != selector
            or tid is not None
            and not task
            or cid is not None
            and (not context or cid != binding.get("localContext"))
            or data.get("messageId") is not None
            and not isinstance(data["messageId"], str)
            or data.get("role") != "user"
            or not data["parts"]
        ):
            raise A2ARequestError(-32602, "Invalid federated agent selection or message.")
        if not ctx.principal.permits(routes[selector].access.get("scopes", [])):
            raise A2ARequestError(-32600, "Insufficient scope for this skill.")
        metadata.pop("owner", None)
        outbound = {
            "kind": "message",
            "role": "user",
            "parts": data["parts"],
            "messageId": data.get("messageId") or str(uuid4()),
        }
        if metadata:
            outbound["metadata"] = metadata
        for k in ("taskId", "contextId"):
            if binding.get(k):
                outbound[k] = binding[k]
        return await delegate(ctx, selector, binding, tid, outbound)

    async def read(tid, ctx):
        return await task(tid, ctx, False)

    async def cancel(tid, ctx):
        return await task(tid, ctx, True)

    g.a2a.options.update(on_message=message, on_get_task=read, on_cancel_task=cancel)
    g.a2a.delegated = True

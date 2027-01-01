"""Host-controlled human review and single-use MCP approval continuations."""

from __future__ import annotations

import asyncio
import base64
import copy
import hmac
import json
import logging
import re
import secrets
import time
from datetime import datetime, timezone
from html import escape as _escape_html
from urllib.parse import parse_qs
from uuid import uuid4

from starlette.responses import HTMLResponse, JSONResponse

from .gateway import AgentGateway, ConfigurationError, Principal, invoke
from .operations import hash_arguments
from .state import MemoryStore, StateStore


def _now():
    return time.time_ns() // 1_000_000


def _match(principal_id, tool, fingerprint):
    return f"approval-match:{principal_id}:{tool}:{fingerprint}"


def escape(value):
    return _escape_html(
        re.sub(
            r"[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ud800-\udfff\ufeff]",
            lambda m: f"\\u{ord(m[0]):04x}",
            value,
        )
    )


def _form_token(secret, row, approver):
    msg = f"{row['id']}:{row['status']}:{row['argsHash']}:{approver.id}".encode()
    return base64.urlsafe_b64encode(hmac.digest(secret, msg, "sha256")).decode().rstrip("=")


def _page(row, csrf):
    tag = escape(row["status"])
    name = escape(row["principalName"])
    evidence = escape(json.dumps(row["args"], ensure_ascii=False, indent=2))
    terms = (
        f"<p><strong>What this does</strong> {escape(row['terms'])}</p>" if row.get("terms") else ""
    )
    page = (
        f"<h1>Approval {tag}</h1><p><strong>{escape(row['tool'])}</strong> wants to run as "
        f"<code>{name}</code>.</p>{terms}<h2>Arguments</h2><pre>{evidence}</pre>"
    )
    if tag == "pending":
        hidden = f'<input type="hidden" name="csrf" value="{csrf}">' if csrf else ""
        until = datetime.fromtimestamp(row["expiresAt"] / 1000, timezone.utc).isoformat()
        page += (
            f'<form method="post">{hidden}<button name="decision" value="approve">Approve</button>'
            f'<button name="decision" value="deny">Deny</button></form><p>Expires {until}</p>'
        )
    elif tag == "superseded":
        page += "<p>These terms changed. Review the newer request.</p>"
    else:
        by = " by " + escape(row["approverName"]) if row.get("approverName") else ""
        page += f"<p>This request was {tag}{by}. You can close this page.</p>"
    return page


def _html(body, status=200):
    return HTMLResponse(
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        "<title>Approval</title><style>body{font:16px/1.5 system-ui;max-width:40rem;margin:3rem auto;"
        "padding:0 1rem}pre{overflow:auto;background:#f6f8fa;padding:1rem}button{font:inherit;padding:"
        ".5rem 1rem;margin-right:1rem}button:first-of-type{background:#1a7f37;color:white}</style>"
        f"</head><body>{body}</body></html>",
        status,
        headers={
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "content-security-policy": "default-src 'none'; "
            "style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        },
    )


def _failed(message):
    return {"isError": True, "content": [{"type": "text", "text": message}]}


class ApprovalGate:
    """Use check/decide directly, or mount by passing approvals to AgentGateway.

    The host authenticates the approver independently. A model's elicitation
    response never grants permission. Only a fresh decision in the store can.
    """

    def __init__(
        self,
        store: StateStore | None = None,
        *,
        path="/approvals",
        url=None,
        require=(),
        ttl_ms=300_000,
        pending_limit=10,
        on_request=None,
        on_event=None,
        describe=None,
        authenticate_approver=None,
        separate_requester=False,
        allow_anonymous_decisions=False,
        csrf_secret=None,
        channels=(),
    ):
        self.store = store if store is not None else MemoryStore()
        if (
            not getattr(self.store, "take_is_atomic", False)
            or not callable(getattr(self.store, "add", None))
            or not callable(getattr(self.store, "compare_and_set", None))
            or not isinstance(ttl_ms, int)
            or ttl_ms < 1
            or not isinstance(pending_limit, int)
            or pending_limit < 1
            or not re.fullmatch(r"(?:/[a-zA-Z0-9_-]+)+", path)
        ):
            raise ConfigurationError(
                "Expected atomic approval storage, a safe route and positive approval limits"
            )
        if isinstance(require, (str, bytes)):
            raise ConfigurationError(
                "Approval require must be a collection of tool names or a matcher"
            )
        self.path, self.require, self._url = (
            path,
            require if callable(require) else frozenset(require),
            url,
        )
        self._pending_work: set[asyncio.Task] = set()
        self.ttl_ms, self.limit = ttl_ms, pending_limit
        self.authenticate, self.separate = authenticate_approver, separate_requester
        self.allow_anonymous = allow_anonymous_decisions
        self.secret = (
            csrf_secret.encode()
            if isinstance(csrf_secret, str)
            else csrf_secret or secrets.token_bytes(32)
        )
        if not self.secret:
            raise ConfigurationError("Empty CSRF secret")
        self.channels = tuple(channels)
        self.on_request, self.on_event, self.describe = on_request, on_event, describe
        self._gateway: AgentGateway | None = None

    def is_required(self, tool, principal):
        return (
            self.require(tool, principal)
            if callable(self.require)
            else "*" in self.require or tool in self.require
        )

    def url(self, ident):
        if self._url:
            return self._url(ident)
        return (self._gateway.absolute(self.path) if self._gateway else self.path) + "/" + ident

    async def _emit(self, row, agent, ok):
        event = {"tool": row["tool"], "agent": agent, "approvalId": row["id"], "ok": ok}
        if self._gateway:
            await self._gateway.emit("approval", **event)
        if self.on_event:
            try:
                await invoke(self.on_event, dict(type="approval", **event))
            except Exception:
                pass

    async def get(self, ident: str) -> dict | None:
        row = await self.store.get("approval:" + ident)
        return row if row and row["expiresAt"] > _now() and row["id"] == ident else None

    async def _slots(self, record, *, reserve=False):
        """Keep one expiry per pending ID. Replace only the snapshot we read."""
        principal = record["principalId"]
        key = "approval-pending:" + principal
        for _ in range(64):
            current = await self.store.get(key)
            if current is None and not reserve:
                return True
            now = _now()
            slots = {}
            if type(current) is int:
                if current > 0:
                    for binding in await self.store.list("approval:"):
                        row = await self.store.get(binding)
                        if (
                            row
                            and row.get("status") == "pending"
                            and row.get("principalId") == principal
                            and row["expiresAt"] > now
                            and binding == "approval:" + row["id"]
                        ):
                            slots[row["id"]] = row["expiresAt"]
            elif current is not None:
                for ident, deadline in current.items():
                    if type(deadline) is not int:
                        raise ValueError("Invalid pending approval deadline")
                    if deadline > now:
                        slots[ident] = deadline
            allowed = not reserve or len(slots) < self.limit
            if reserve and allowed:
                slots[record["id"]] = record["expiresAt"]
            elif not reserve:
                slots.pop(record["id"], None)
            if not allowed and type(current) is not int:
                return False
            ttl = max(1, (max(slots.values(), default=now) - now) / 1000)
            won = (
                await self.store.add(key, slots, ttl)
                if current is None
                else await self.store.compare_and_set(key, current, slots, ttl)
            )
            if won:
                return allowed
        raise RuntimeError("Could not update pending approval slots")

    async def _run_atomic(self, work):
        if self._gateway:
            return await self._gateway._finish_write(work)
        task = asyncio.create_task(work)
        self._pending_work.add(task)

        def done(t):
            self._pending_work.discard(t)
            if not t.cancelled():
                t.exception()

        task.add_done_callback(done)
        return await asyncio.shield(task)

    async def _finish(self, ident, status, approver=None):
        return await self._run_atomic(self._decision(ident, status, approver))

    async def _decision(self, ident, status, approver):
        row = await self.get(ident)
        if not row or row["status"] != "pending":
            return None
        changed = {**row, "status": status, "decidedAt": _now()}
        if approver:
            changed.update(approverId=approver.id, approverName=approver.name)
            if approver.tenant is not None:
                changed["approverTenant"] = approver.tenant
        if not await self.store.compare_and_set("approval:" + ident, row, changed):
            return None
        await self._emit(
            row,
            "revoked" if status == "revoked" else approver.id if approver else row["principalName"],
            status == "granted",
        )
        try:
            await self._slots(row)
        except Exception:
            logging.getLogger("agentgate").warning(
                "Decided approval slot will expire at its original deadline"
            )
        return changed

    async def revoke(self, ident: str) -> bool:
        return await self._finish(ident, "revoked") is not None

    async def decide(self, ident: str, decision: str, approver: Principal | None = None):
        """Trusted host API. For an HTTP-facing decision use authenticate_approver."""
        if decision not in ("approve", "deny"):
            raise ValueError("Invalid decision")
        return await self._finish(ident, "granted" if decision == "approve" else "denied", approver)

    def _pending(self, ident):
        return {"kind": "pending", "id": ident, "url": self.url(ident)}

    async def check(
        self,
        principal: Principal,
        tool: str,
        args,
        *,
        revision: str | None = None,
        independent=False,
    ):
        return await self._run_atomic(
            self._check(principal, tool, copy.deepcopy(args), revision, independent)
        )

    async def _check(self, principal, tool, args, revision, independent):
        def require_exact(v):
            if isinstance(v, str):
                v.encode("utf-8")
            if type(v) in (int, float) and abs(v) > 9007199254740991:
                raise ValueError("Approval arguments require safe integers")
            if isinstance(v, dict):
                for key, x in v.items():
                    if not isinstance(key, str):
                        raise ValueError("Approval object keys must be strings")
                    require_exact(key)
                    require_exact(x)
            elif isinstance(v, (list, tuple)):
                for x in v:
                    require_exact(x)

        require_exact(args)
        fingerprint = hash_arguments(args)
        match = _match(principal.id, tool, fingerprint)
        ttl = self.ttl_ms / 1000
        for _ in range(12):
            previous = await self.store.get(match)
            row = await self.get(previous) if previous else None
            if row:
                if (row["principalId"], row["tool"], row["argsHash"]) != (
                    principal.id,
                    tool,
                    fingerprint,
                ):
                    raise ValueError("Approval binding mismatch")
                key = "approval:" + previous
                state = row["status"]
                if row.get("revision") != revision or row.get("tenant") != principal.tenant:
                    if state in ("pending", "granted"):
                        if not await self.store.compare_and_set(
                            key, row, {**row, "status": "superseded"}
                        ):
                            continue
                        if state == "pending":
                            await self._slots(row)
                        await self._emit(row, principal.name, False)
                elif state == "pending":
                    return self._pending(previous)
                elif state == "granted":
                    grant = await self.store.take(key)
                    if not grant or grant["status"] != "granted" or grant["expiresAt"] <= _now():
                        continue
                    if (
                        not independent
                        or grant.get("approverId")
                        and grant["approverId"] != principal.id
                    ):
                        return {"kind": "approved"}
                    await self._emit(row, principal.name, False)
                elif state == "denied":
                    if await self.store.compare_and_set(match, previous, ""):
                        return {"kind": "denied", "id": previous}
                    continue
            ident, now = secrets.token_urlsafe(18), _now()
            fresh = {
                "id": ident,
                "principalId": principal.id,
                "principalName": principal.name,
                "status": "pending",
                "argsHash": fingerprint,
                "tool": tool,
                "args": args,
                "createdAt": now,
                "expiresAt": now + self.ttl_ms,
            }
            if revision is not None:
                fresh["revision"] = revision
            if principal.tenant is not None:
                fresh["tenant"] = principal.tenant
            if self.describe:
                fresh["terms"] = await invoke(self.describe, tool, copy.deepcopy(args))
            if not await self._slots(fresh, reserve=True):
                if await self.store.get(match) != previous:
                    continue
                raise RuntimeError("Too many pending approvals")
            won = False
            try:
                await self.store.set("approval:" + ident, fresh, ttl)
                won = (
                    await self.store.add(match, ident, ttl)
                    if previous is None
                    else await self.store.compare_and_set(match, previous, ident, ttl)
                )
            finally:
                if not won:
                    await self.store.delete("approval:" + ident)
                    await self._slots(fresh)
            if won:
                notice = self._pending(ident)
                if self.on_request:
                    try:
                        await invoke(
                            self.on_request,
                            {
                                "id": ident,
                                "url": notice["url"],
                                "tool": tool,
                                "principal": principal,
                                "arguments": args,
                                "expiresAt": fresh["expiresAt"],
                            },
                        )
                    except Exception:
                        pass
                return notice
        raise RuntimeError("Could not create an approval request")

    def mount(self, gateway):
        if self._gateway is not None:
            raise ConfigurationError("Create a separate approval gate for each gateway")
        self._gateway = gateway
        for method in ("GET", "POST"):
            gateway.route(method, self.path + "/*")(self._handle)

    async def _handle(self, request):
        gateway = self._gateway
        if gateway is None:
            raise ConfigurationError("Mount the approval gate before handling requests")
        raw = request.scope["path"]
        root = request.scope.get("root_path", "")
        if root and raw.startswith(root + "/"):
            raw = raw[len(root) :]
        ident = raw.rstrip("/").removeprefix(gateway.path(self.path + "/"))
        row = await self.get(ident) if re.fullmatch(r"[\w-]{1,128}", ident, re.ASCII) else None
        if not row:
            return JSONResponse({"error": "not_found"}, 404)
        who, csrf = None, None
        if self.authenticate:
            who = await invoke(self.authenticate, request, copy.deepcopy(row))
            if not who or not who.id or who.anonymous:
                return _html("Sign in to decide this request.", 401)
            if "approvals:admin" not in who.scopes:
                if row.get("tenant") and row["tenant"] != who.tenant:
                    return JSONResponse({"error": "not_found"}, 404)
                if self.separate and row["principalId"] == who.id:
                    return _html("The requester cannot approve their own request.", 403)
            csrf = _form_token(self.secret, row, who)
        elif request.method == "POST" and not self.allow_anonymous:
            return _html("Approval decisions need an authenticated approver.", 401)
        if request.method == "GET":
            return _html(_page(row, csrf))
        if request.headers.get("origin") not in (None, gateway.url) or request.headers.get(
            "sec-fetch-site"
        ) not in (None, "same-origin", "none"):
            return _html("Decisions must originate on this site.", 403)
        form = parse_qs((await request.body()).decode("utf-8", "replace"), keep_blank_values=True)
        if csrf and not hmac.compare_digest(form.get("csrf", [""])[0].encode(), csrf.encode()):
            return _html("This form is stale or did not come from the approval page.", 403)
        decision = form.get("decision", [""])[0]
        if decision not in ("approve", "deny"):
            return JSONResponse({"error": "invalid_decision"}, 400)
        updated = await self.decide(ident, decision, who)
        if updated:
            return _html(_page(updated, None))
        existing = await self.get(ident)
        return (
            _html(_page(existing, None), 409)
            if existing
            else JSONResponse({"error": "not_found"}, 404)
        )

    async def authorize(self, info, args, ctx, params, modern):
        name, principal = info["name"], ctx.principal
        if not info.get("requiresApproval") and not self.is_required(name, principal):
            return None
        if modern and "requestState" in params:
            state = params["requestState"]
            pinned = (
                await self.store.take("mcp:mrtr:" + state)
                if isinstance(state, str) and state
                else None
            )
            if not pinned:
                return {
                    "error": {
                        "code": -32602,
                        "message": "Unknown, expired or already-used requestState: retry the original call",
                    }
                }
            if (
                pinned["principal"] != principal.id
                or pinned["tool"] != name
                or hash_arguments(json.loads(pinned["args"])) != hash_arguments(args)
            ):
                return {
                    "error": {
                        "code": -32602,
                        "message": "requestState does not match this principal, tool and arguments",
                    }
                }
        responses = params.get("inputResponses")
        reply = responses.get("approval") if isinstance(responses, dict) else None
        if modern and isinstance(reply, dict) and reply.get("action") in ("decline", "cancel"):
            return _failed("Approval declined: the call was not executed.")
        try:
            outcome = await self.check(principal, name, args)
        except Exception:
            return _failed(
                "Approval service unavailable; the call was not executed. Try again later."
            )
        if outcome["kind"] == "approved":
            return None
        ident = outcome["id"]
        url = self.url(ident)
        notice = {
            "id": ident,
            "url": url,
            "tool": name,
            "status": outcome["kind"],
            "channel": "link",
        }
        if outcome["kind"] == "denied":
            return {
                **_failed("Approval denied: a human rejected this call."),
                "structuredContent": {"approval": notice},
            }
        if modern and isinstance(ctx.client_capabilities.get("elicitation"), dict):
            token = str(uuid4())
            encoded = json.dumps(args, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            await self.store.set(
                "mcp:mrtr:" + token,
                {"principal": principal.id, "tool": name, "args": encoded, "approvalId": ident},
                600,
            )
            schema = {
                "type": "object",
                "properties": {
                    "decision": {"type": "string", "enum": ["approve", "deny"], "title": "Decision"}
                },
                "required": ["decision"],
            }
            message = (
                f"Approve {name}? It will run with your permissions. The human must decide at {url} - "
                f"answering here alone does not authorize it. Arguments: {encoded[:300]}"
            )
            elicit = {
                "method": "elicitation/create",
                "params": {"mode": "form", "message": message, "requestedSchema": schema},
            }
            return {
                "resultType": "input_required",
                "inputRequests": {"approval": elicit},
                "requestState": token,
            }
        result = _failed(f"Approval required: open {url} and approve, then retry this call.")
        for channel, deliver in self.channels:
            try:
                delivered = await invoke(
                    deliver,
                    {
                        "id": ident,
                        "url": url,
                        "tool": name,
                        "principal": principal,
                        "arguments": copy.deepcopy(args),
                    },
                )
                if delivered:
                    result = copy.deepcopy(delivered)
                    notice["channel"] = channel
                    break
            except Exception:
                continue
        if info.get("outputSchema"):
            result["isError"] = True
        result.setdefault("structuredContent", {})["approval"] = notice
        return result

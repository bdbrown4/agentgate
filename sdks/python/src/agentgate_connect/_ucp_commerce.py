"""Merchant-side consent, replay boundaries and public response validation."""

from __future__ import annotations

import asyncio
import json
import re
import time
from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass, replace
from datetime import datetime
from types import MappingProxyType
from typing import Any
from urllib.parse import urlsplit

from ._ucp import _secure
from ._ucp_catalog import CONTRACT, UcpError
from ._ucp_catalog import public_condition as check
from .gateway import _origin, invoke
from .operations import hash_arguments
from .schema import _equal, dumps, validate_json_schema

_PRIVATE = frozenset(CONTRACT["privateFields"])
_EMPTY = {"type": "object", "additionalProperties": False, "properties": {}}


@dataclass(frozen=True)
class UcpCommerce:
    """Host callbacks. Each resource maps actions to functions accepting a UcpRequest."""

    authorize: Callable
    execute_once: Callable | None = None
    approve_completion: Callable | None = None
    cart: dict[str, Callable] | None = None
    checkout: dict[str, Callable] | None = None
    order: dict[str, Callable] | None = None


@dataclass(frozen=True, repr=False)
class UcpRequest:
    """A detached message. Verify the exact signed bytes and ownership in authorize."""

    operation: str
    platform: str
    transport: str
    method: str
    url: str
    headers: dict[str, str]
    raw_body: bytes
    body: dict[str, Any]
    id: str | None = None
    idempotency_key: str | None = None
    principal: str | None = None
    approved_checkout: dict[str, Any] | None = None


def prepare(config: UcpCommerce) -> tuple[dict[str, Callable], bool]:
    def required(fn):
        if not callable(fn):
            raise ValueError("Missing required UCP commerce callback")

    required(config.authorize)
    if config.cart is not None or config.checkout is not None:
        required(config.execute_once)
    if config.checkout is not None:
        required(config.approve_completion)
    handoff = config.cart is not None and not any(
        key in config.cart for key in ("get", "update", "cancel")
    )
    available = {}
    for op in CONTRACT["operations"]:
        kind = op["capability"]
        if kind not in ("cart", "checkout", "order"):
            continue
        resource = getattr(config, kind)
        action = op["name"].split("_")[0]
        if resource is None or (kind == "cart" and handoff and action != "create"):
            continue
        required(resource.get(action))
        available[op["name"]] = resource[action]
    if not available:
        raise ValueError("No UCP commerce resources")
    return available, handoff


def _fields(value, depth=0, card=False, local=""):
    check(depth <= 48)
    if isinstance(value, list):
        for item in value:
            _fields(item, depth + 1, card)
    elif isinstance(value, dict):
        for name, item in value.items():
            key = re.sub(r"[\s_.-]", "", name.lower())
            check(
                key not in _PRIVATE
                and not (key == "number" and (card or value.get("type") == "card"))
            )
            if re.search(r"(?i:(?:^|[_-])url)$", name) or name.endswith(("Url", "URL")):
                check(_secure(item, local=local if depth == 0 and name == "continue_url" else ""))
            _fields(item, depth + 1, key in ("card", "creditcard"))


def _check(result, schema, ctx, allowed):
    value = json.loads(dumps(result))
    check(not validate_json_schema(schema, value))
    check(ctx.id is None or value["id"] == ctx.id)
    _fields(value, local=ctx.url)
    for inst in value.get("payment", {}).get("instruments", []):
        check(inst["handler_id"] in allowed)
    if link := value.get("continue_url"):
        check(
            _origin(urlsplit(link).scheme + "://" + urlsplit(link).netloc)
            == _origin(urlsplit(ctx.url).scheme + "://" + urlsplit(ctx.url).netloc)
        )
    lines = value["line_items"]
    check(len(lines) == len({line["id"] for line in lines}))
    for line in lines:
        qty = line["quantity"]
        if isinstance(qty, dict):
            n, k = qty["total"], qty["fulfilled"]
            status = (
                "removed" if n == 0 else "fulfilled" if k == n else "partial" if k else "processing"
            )
            check(k <= n and line["status"] == status)
    totals = [t for t in value["totals"] if t["type"] == "total"]
    check(len(totals) == 1 and totals[0]["amount"] >= 0)
    status = value.get("status")
    check(status != "requires_escalation" or value.get("continue_url"))
    check((status == "completed") == ("order" in value))
    if ctx.operation == "cancel_checkout":
        check(status == "canceled")
    if ctx.operation == "complete_checkout":
        check(status in ("completed", "complete_in_progress", "requires_escalation"))
    if ctx.operation in ("create_checkout", "update_checkout"):
        check(status not in ("completed", "complete_in_progress", "canceled"))
    if status in ("ready_for_complete", "completed", "canceled"):
        check(not value.get("actions"))
    return value


def _unchanged(a, b):
    return _equal(vars(a), vars(b))


async def run_commerce(cfg, handlers, handoff, op, request, allowed, gateway):
    name, kind = op["name"], op["capability"]
    action = name.split("_")[0]
    body = request.body.copy()
    if action == "complete":
        body.pop("cart_id", None)
    if action == "create" and isinstance(body.get("cart_id"), str):
        for field in ("line_items", "context", "buyer"):
            body.pop(field, None)
    if validate_json_schema(op.get("schema", _EMPTY), body):
        raise UcpError(400, "invalid_request", "Invalid UCP commerce request.")
    original = replace(request, body=body)
    decision = deepcopy(original)
    principal = await invoke(cfg.authorize, decision)
    if (
        not isinstance(principal, str)
        or not principal.strip()
        or not _unchanged(original, decision)
    ):
        raise UcpError(403, "forbidden", "UCP operation not authorized.")
    ctx = replace(original, principal=principal)
    schema = CONTRACT["outputs"]["handoff" if kind == "cart" and handoff else kind]
    if action == "get":
        return _check(await invoke(handlers[name], deepcopy(ctx)), schema, ctx, allowed)
    key = {
        "platform": ctx.platform,
        "principal": principal,
        "operation": name,
        "idempotencyKey": ctx.idempotency_key,
    }
    if ctx.id is not None:
        key["id"] = ctx.id
    key["fingerprint"] = hash_arguments(dict(key, body=body))

    async def write():
        mutation = deepcopy(ctx)
        if action == "complete":
            read = replace(mutation, operation="get_checkout", body={}, idempotency_key=None)
            current = _check(
                await invoke(handlers["get_checkout"], deepcopy(read)), schema, read, allowed
            )
            expires = float("inf")
            if at := current.get("expires_at"):
                expires = datetime.fromisoformat(at.upper().replace("Z", "+00:00")).timestamp()
            if current["status"] != "ready_for_complete" or expires <= time.time():
                raise UcpError(409, "checkout_not_ready", "Checkout is not ready for completion.")
            proposal, terms = deepcopy(mutation), deepcopy(current)
            if (
                await invoke(cfg.approve_completion, proposal, terms) is not True
                or not _unchanged(mutation, proposal)
                or not _equal(current, terms)
                or expires <= time.time()
            ):
                raise UcpError(403, "approval_required", "Buyer approval required.")
            mutation = replace(mutation, approved_checkout=current)
        return _check(await invoke(handlers[name], mutation), schema, ctx, allowed)

    # No host re-entry can start a second write, or use a saved callback after replay.
    active, pending = True, None
    owner = asyncio.get_running_loop()

    async def run():
        nonlocal pending
        if not active or asyncio.get_running_loop() is not owner:
            raise RuntimeError("Journal invocation closed")
        if pending is None:
            pending = asyncio.create_task(write())
        return deepcopy(await pending)

    async def journal():
        nonlocal active
        try:
            result = await invoke(cfg.execute_once, MappingProxyType(key), run)
            return _check(result, schema, ctx, allowed)
        finally:
            active = False
            if pending is not None and not pending.done():
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)

    # Keeping the journal and its write together also preserves a caller's
    # idempotency record if an MCP deadline fires after a merchant capture.
    return await gateway._finish_write(journal())

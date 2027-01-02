"""Paid HTTP and MCP resource mounting. Both transports share claim recovery."""

from __future__ import annotations

import asyncio
import base64
import logging
import re
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from urllib.parse import quote_from_bytes

from starlette.responses import JSONResponse, Response

from ..gateway import AgentGateway, invoke
from ..operations import stable_stringify
from .money import assert_money, format_money
from .mpp import HEADER, Mpp, MppError, encode_receipt, serialize_challenge, sha

_PROBLEMS = {
    "payment_required": [
        "payment-required",
        "Payment is required for this resource. Retry with an MPP credential.",
    ],
    "malformed": [
        "malformed-credential",
        "The credential is malformed. Retry with a valid MPP credential.",
    ],
    "invalid_challenge": [
        "invalid-challenge",
        "The challenge is not valid here. Retry with the challenge this resource issued.",
    ],
    "request_mismatch": [
        "verification-failed",
        "The credential was issued for a different request. Retry with a credential for this exact request.",
    ],
    "method_mismatch": [
        "verification-failed",
        "The credential is for another payment method. Retry with a supported method.",
    ],
    "unsupported_method": [
        "method-unsupported",
        "The payment method is not supported here. Retry with a supported method.",
    ],
    "expired": ["payment-expired", "The challenge expired. Retry with a fresh challenge."],
    "verification_failed": [
        "verification-failed",
        "The payment could not be verified. Retry with a valid credential, or contact the operator with your receipt.",
    ],
    "in_progress": [
        "payment-required",
        "The payment is already being processed. Retry with the same credential shortly - you will not be charged twice.",
    ],
}
_REFUND = "Payment accepted but delivery failed. It is under refund review - do not pay again."
_FAILED = "Payment accepted but delivery failed. Retry with the same credential - no second charge."
_PRIVATE = {"cache-control": "private, no-store"}
_EXPOSE = {"access-control-expose-headers": "WWW-Authenticate, Payment-Receipt"}
_FILTER = {
    "authorization",
    "set-cookie",
    "proxy-authorization",
    "payment-authorization",
    "connection",
    "transfer-encoding",
    "content-length",
}


@dataclass(frozen=True)
class MppTool:
    name: str
    input_schema: dict
    deliver: Callable
    description: str | None = None
    timeout_ms: int | None = None


def _problem(code):
    suffix, detail = _PROBLEMS[code]
    return {
        "error": code,
        "type": "https://paymentauth.org/problems/" + suffix,
        "title": suffix.replace("-", " ").title(),
        "status": 402,
        "detail": detail,
    }


async def _heartbeat(mpp, v):
    while True:
        await asyncio.sleep(max(0.01, mpp.lease_ms / 3000))
        try:
            if not await mpp.renew(v):
                return
        except Exception:
            logging.getLogger("agentgate").warning("Delivery heartbeat failed. Will retry.")


async def _fulfill(mpp, v, deliver, failure):
    """A worker that lost the lease must serve the durable result, never its own."""
    ident = v["challenge"]["id"]
    keeper = None
    try:
        if v.get("claim"):
            keeper = asyncio.create_task(_heartbeat(mpp, v))
            try:
                result = await deliver(dict(v, fulfillmentId=ident))
            except Exception as exc:
                logging.getLogger("agentgate").exception("Paid delivery failed")
                state = "failed"
                if failure:
                    try:
                        state = await invoke(
                            failure,
                            exc,
                            {
                                "challenge": v["challenge"],
                                "receipt": v["receipt"],
                                "fulfillmentId": ident,
                            },
                        )
                    except Exception:
                        state = "refund-review"
                if state not in ("failed", "refund-review"):
                    state = "refund-review"
                if await mpp.fail(v, exc, state):
                    return state, {}
            else:
                if await mpp.record(v, result):
                    return "delivered", result
    except Exception:
        pass
    finally:
        if keeper:
            keeper.cancel()
            with suppress(asyncio.CancelledError):
                await keeper
    try:
        if row := await mpp.outcome(ident):
            return row.get("status", "delivered"), row.get("delivered") or {}
    except Exception:
        pass
    return "pending", {}


async def _read(response, request):
    """Run the ASGI response exactly once, including streams, files and background work."""
    headers: dict[str, str] = {}
    result = {}
    data = bytearray()

    async def capture(event):
        if event["type"] == "http.response.start":
            result["status"] = event["status"]
            for key, value in event.get("headers", []):
                key = key.decode("latin-1").lower()
                if key in _FILTER:
                    continue
                text = value.decode("latin-1")
                headers[key] = headers[key] + ", " + text if key in headers else text
        elif event["type"] == "http.response.body":
            data.extend(event.get("body", b""))

    async def receive():
        await asyncio.Event().wait()

    scope = dict(request.scope, asgi={"version": "3.0", "spec_version": "2.4"}, extensions={})
    await response(scope, receive, capture)
    result["headers"] = headers
    try:
        result["body"] = data.decode("utf-8")
    except UnicodeDecodeError:
        result.update(body=base64.b64encode(data).decode("ascii"), bodyEncoding="base64")
    return result


def _restore(result, headers):
    body = result.get("body", "")
    if result.get("bodyEncoding") == "base64":
        body = base64.b64decode(body, validate=True)
    safe = {k.lower(): v for k, v in result.get("headers", {}).items() if k.lower() not in _FILTER}
    return Response(body, result.get("status", 200), headers={**safe, **headers})


def mount_mpp(
    gateway: AgentGateway,
    *,
    mpp: Mpp,
    path: str,
    price: dict,
    deliver: Callable,
    method="GET",
    auth=None,
    request=None,
    description=None,
    on_delivery_failure=None,
    mcp_tool: MppTool | None = None,
):
    """Mount a priced HTTP response and optionally a paid MCP tool.

    The delivery callback receives (request, verification). Use fulfillmentId as
    a host idempotency key, even after a crash. A receipt means the configured
    method accepted a proof. It is not a bank settlement.
    """
    checked_price = assert_money(price, allow_zero=True)
    currency = checked_price["format"]
    amount = {
        "minor": checked_price["minor"],
        "currency": currency["code"],
        "decimals": currency["decimals"],
    }
    if "network" in currency:
        amount["network"] = currency["network"]
    label = format_money(checked_price)
    sign_in = gateway.has_identity if auth is None else auth
    if method not in ("GET", "POST"):
        raise ValueError("MPP expects GET or POST")

    @gateway.route(method, path, authenticated=auth is not False)
    async def resource(req, principal=None):
        if sign_in and (not principal or principal.anonymous):
            return JSONResponse(
                {"error": "unauthorized"}, 401, headers={**_PRIVATE, "www-authenticate": "Bearer"}
            )
        alt = bool(re.match(r"(?ai)^bearer\s+", req.headers.get("authorization", "")))
        transport = HEADER if alt else "Authorization"
        token = req.headers.get(transport)
        pathname = (req.scope.get("raw_path") or b"").decode("ascii") or req.url.path
        if request:
            bound = await invoke(request, req)
        else:
            q = quote_from_bytes(
                req.scope.get("query_string", b""), safe="!$%&()*+,-./:;=?@[\\]^_`{|}~"
            )
            bound = {"method": method, "path": pathname, "query": "?" + q if q else ""}
            if method == "POST" and (raw := await req.body()):
                bound["bodyHash"] = sha(raw)
        terms = mpp._bind(bound, amount, principal)

        def challenge(code, receipt=None):
            headers = {**_PRIVATE, **_EXPOSE}
            body = _problem(code)
            if receipt:
                headers["payment-receipt"] = encode_receipt(receipt)
                body["receipt"] = receipt
                if code == "verification_failed":
                    body["detail"] = _REFUND
            if code == "in_progress":
                headers["retry-after"] = "1"
            if not receipt and code != "in_progress":
                c = mpp.issue(
                    terms,
                    description=description or f"{method} {pathname} for {label}",
                    header=HEADER if alt else None,
                )
                if not c.get("description", "").isascii():
                    body["description"] = c.pop("description")
                body["challenge"] = headers["www-authenticate"] = serialize_challenge(c)
                if code not in ("in_progress", "expired"):
                    headers["vary"] = "Authorization, Payment-Authorization"
                    body.update(amount=checked_price, method=c["method"])
            return JSONResponse(body, 402, headers=headers)

        if not token:
            return challenge("payment_required")

        async def purchase():
            try:
                v = await mpp.verify(token, terms, transport=transport)
            except MppError as e:
                return challenge(e.code, e.receipt)
            except Exception:
                return challenge("in_progress")

            async def send(ctx):
                return await _read(await gateway._call(deliver, req, ctx), req)

            status, result = await _fulfill(mpp, v, send, on_delivery_failure)
            receipt = v["receipt"]
            headers = {**_PRIVATE, "payment-receipt": encode_receipt(receipt)}
            if status == "delivered":
                return _restore(result, headers)
            if status == "pending":
                return JSONResponse(
                    dict(_problem("in_progress"), receipt=receipt),
                    402,
                    headers={**headers, "retry-after": "1"},
                )
            parked = status == "refund-review"
            return JSONResponse(
                {
                    "error": "refund_review" if parked else "delivery_failed",
                    "detail": _REFUND if parked else _FAILED,
                    "receipt": receipt,
                },
                502,
                headers=headers,
            )

        return await gateway._finish_write(purchase())

    if mcp_tool:

        @gateway.tool(
            mcp_tool.name,
            description=mcp_tool.description or description or "A one-time paid tool (MPP).",
            input_schema=mcp_tool.input_schema,
            public=True,
            timeout_ms=mcp_tool.timeout_ms,
        )
        async def paid_tool(args, ctx):
            if sign_in and ctx.principal.anonymous:
                return {
                    "content": [],
                    "error": {"code": -32001, "message": "Authentication required"},
                }
            token = getattr(ctx, "meta", {}).get("org.paymentauth/credential")
            terms = mpp._bind(
                {"tool": mcp_tool.name, "argumentsHash": sha(stable_stringify(args))},
                amount,
                ctx.principal,
            )
            if not token:
                c = mpp.issue(terms, description=f"One-time {mcp_tool.name} for {label}")
                data = {
                    "challenge": serialize_challenge(c),
                    "amount": checked_price,
                    "method": c["method"],
                }
                return {
                    "content": [],
                    "error": {"code": -32042, "message": "Payment Required", "data": data},
                }

            async def purchase():
                try:
                    v = await mpp.verify(token, terms, transport="Authorization")
                except Exception as exc:
                    e = exc if isinstance(exc, MppError) else MppError("in_progress")
                    detail = (
                        _REFUND
                        if e.receipt and e.code == "verification_failed"
                        else _PROBLEMS[e.code][1]
                    )
                    data = {"error": e.code, "detail": detail}
                    if e.receipt:
                        data["receipt"] = e.receipt
                    if e.code == "in_progress":
                        return {
                            "content": [],
                            "error": {
                                "code": -32603,
                                "message": "Payment in progress",
                                "data": data,
                            },
                        }
                    if not e.receipt:
                        c = mpp.issue(terms)
                        data.update(challenge=serialize_challenge(c), method=c["method"])
                    return {
                        "content": [],
                        "error": {
                            "code": -32043,
                            "message": "Payment verification failed",
                            "data": data,
                        },
                    }

                async def send(info):
                    result = await gateway._call(mcp_tool.deliver, args, info)
                    if not isinstance(result, dict):
                        raise ValueError("Expected an object")
                    return result

                status, result = await _fulfill(mpp, v, send, on_delivery_failure)
                ref = v["receipt"]["reference"]
                meta = {"org.paymentauth/receipt": v["receipt"]}
                if status == "delivered":
                    text = f"Paid {label}; receipt {ref}."
                    return {"content": [{"type": "text", "text": text}], **result, "_meta": meta}
                text = f"Payment accepted ({ref}) but delivery failed."
                if status == "refund-review":
                    text = f"Payment accepted ({ref}) but delivery failed; it is under refund review - do not pay again."
                elif status == "pending":
                    text = f"Payment accepted ({ref}); delivery is still in progress elsewhere. Retry with the same credential - no second charge."
                else:
                    text += " Retry with the same credential - no second charge."
                return {"content": [{"type": "text", "text": text}], "isError": True, "_meta": meta}

            return await gateway._finish_write(purchase())

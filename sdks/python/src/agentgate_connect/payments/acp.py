"""Opt-in ACP merchant checkout. The payment engine owns consent, limits and dispatch."""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from secrets import token_urlsafe
from typing import Protocol
from urllib.parse import quote
from uuid import uuid4

from starlette.responses import JSONResponse

from .._protocol import strict_json
from ..gateway import AgentGateway, Principal, invoke
from ..operations import hash_arguments
from ..state import StateStore
from ._acp_lease import CheckoutLease, LeaseLost
from ._iso4217 import minor_digits
from .engine import PaymentsEngine
from .money import Money, assert_money, money, money_format, now_ms, stamp

ACP_SNAPSHOT = "2026-04-17"
ACP_SUPPORTED_VERSIONS = (ACP_SNAPSHOT, "2026-01-16")


class AcpMerchantHost(Protocol):
    """Merchant code owns product prices, shipping, instruments and order records.

    validate_token, fulfillment_options, sign_checkout and get_order are optional.
    Redemption and order creation must safely replay the same session on recovery.
    Return one line per request, preserving duplicate IDs and quantities.
    Implement totals(lines, selections) when offering a choice of fulfillment.
    Each selection has type, optionId and itemIds. Empty itemIds means the cart.
    """

    name: str
    currency: str

    def line_items(self, items: list[dict]): ...
    def totals(self, line_items: list[dict], selections: list[dict]): ...
    def handlers(self): ...
    def redeem_token(self, payment: dict): ...
    def create_order(self, order: dict): ...


def _line(kind, text, amount):
    return {"type": kind, "display_text": text, "amount": amount}


class SandboxAcpMerchant:
    """Isolated demo merchant. Tokens and orders are process-local, never live credentials."""

    def __init__(
        self,
        catalog,
        *,
        name="AgentGate Sandbox Merchant",
        currency="USD",
        shipping=None,
        sign_checkout=None,
        token_secret=None,
    ):
        if os.getenv("AGENTGATE_ALLOW_SANDBOX") != "1":
            raise ValueError("Simulated payments require AGENTGATE_ALLOW_SANDBOX=1")
        if os.getenv("NODE_ENV") == "production" and not token_secret:
            raise ValueError("The sandbox needs an explicit secret in production")
        self.name, self.currency, self.sign_checkout = name, currency, sign_checkout
        self.catalog, self.shipping = deepcopy(catalog), deepcopy(shipping)
        self._tokens, self._orders = {}, {}
        self._lock = asyncio.Lock()
        fmt = money_format(currency, minor_digits(currency))
        for price in [v["price"] for v in self.catalog.values()] + (
            [shipping] if shipping is not None else []
        ):
            if assert_money(price, allow_zero=True)["format"] != fmt:
                raise ValueError("Use one currency at its ISO 4217 precision")

    def line_items(self, items):
        return [
            dict(
                i,
                name=self.catalog[i["id"]]["name"],
                unit_amount=self.catalog[i["id"]]["price"]["minor"],
            )
            for i in items
        ]

    def totals(self, lines, selections=None):
        subtotal = sum(i["unit_amount"] * i["quantity"] for i in lines)
        shipping = (self.shipping or {}).get("minor", 0)
        return {
            "currency": self.currency,
            "subtotal": subtotal,
            "shipping": shipping,
            "total": subtotal + shipping,
        }

    def handlers(self):
        return [
            {
                "id": "sandbox_token",
                "name": "dev.agentgate.sandbox.token",
                "version": ACP_SNAPSHOT,
                "spec": "https://agentgate.dev/specs/sandbox-token",
                "requires_delegate_payment": False,
                "requires_pci_compliance": False,
                "psp": "agentgate-sandbox",
                "config_schema": "https://agentgate.dev/schemas/sandbox-config.json",
                "instrument_schemas": ["https://agentgate.dev/schemas/sandbox-instrument.json"],
                "config": {"mode": "test"},
            }
        ]

    def fulfillment_options(self):
        return [
            {
                "type": "digital",
                "id": "digital",
                "title": "Digital delivery",
                "totals": [_line("fulfillment", "Digital delivery", 0)],
            }
        ]

    def issue_token(self, principal_id, session_id=None):
        token = "spt_sbx_" + token_urlsafe(24)
        self._tokens[token] = (principal_id, session_id)
        return token

    def validate_token(self, payment):
        entry = self._tokens.get(payment["token"])
        if (
            payment["handlerId"] != "sandbox_token"
            or not entry
            or entry[0] != payment["principalId"]
            or (entry[1] is not None and entry[1] != payment["session"]["id"])
        ):
            raise ValueError("Invalid sandbox token")

    async def redeem_token(self, payment):
        async with self._lock:
            self.validate_token(payment)
            del self._tokens[payment["token"]]
            return {"reference": "tok_ref_" + token_urlsafe(18)}

    async def create_order(self, order):
        async with self._lock:
            session = order["session"]
            for old in self._orders.values():
                if old["checkout_session_id"] == session["id"]:
                    return deepcopy(old)
            n = len(self._orders) + 1
            ident = f"ord_{n}"
            self._orders[ident] = {
                "id": ident,
                "checkout_session_id": session["id"],
                "permalink_url": f"https://sandbox.example/orders/{ident}",
                "order_number": str(1000 + n),
                "status": "confirmed",
                "totals": session["totals"],
                "line_items": [
                    {
                        "id": line["id"],
                        "title": line.get("name", line["id"]),
                        "quantity": {"ordered": line["quantity"], "current": line["quantity"]},
                    }
                    for line in session["line_items"]
                ],
            }
            return deepcopy(self._orders[ident])

    def get_order(self, order_id):
        return deepcopy(self._orders.get(order_id))


def _err(status, code, message, param=None):
    obj = {
        "type": "processing_error" if status >= 500 else "invalid_request",
        "code": code,
        "message": message,
    }
    if param:
        obj["param"] = param
    return JSONResponse(
        obj, status, headers={"Retry-After": "1"} if code == "idempotency_in_flight" else None
    )


def _busy():
    return _err(
        409,
        "idempotency_in_flight",
        "A request with this Idempotency-Key is currently being processed",
    )


def _body(rec):
    v = dict(rec["session"])
    if rec.get("checkoutJwt"):
        v["ap2_checkout_jwt"] = rec["checkoutJwt"]
    if rec.get("order"):
        v["order"] = rec["order"]
    return v


def _total(lines):
    return next(v["amount"] for v in lines if v["type"] == "total")


class InvalidCheckout(ValueError):
    pass


def _report(stage, error, ident=None, operation=None, secret=None):
    message = str(error)
    if secret:
        message = message.replace(secret, "[credential]")
    logging.getLogger(__name__).error(
        "ACP %s session=%r operation=%r failed: %r", stage, ident, operation, message[:512]
    )


def _selection(choice) -> tuple[str | None, dict, object]:
    """Accept the short option ID and the structured fulfillment form."""
    if isinstance(choice, str):
        return None, {}, choice
    kind = choice.get("type") if isinstance(choice, dict) else None
    if not isinstance(kind, str) or not kind:
        raise InvalidCheckout("Invalid fulfillment selection")
    details = choice.get(kind)
    if not isinstance(details, dict):
        raise InvalidCheckout("Invalid fulfillment selection")
    return kind, details, details.get("option_id")


def _selections(choices, offered, known):
    if not isinstance(choices, list) or len(choices) > len(offered):
        raise InvalidCheckout("Invalid fulfillment options")
    selected, seen, allocated = [], set(), set()
    for choice in choices:
        kind, details, key = _selection(choice)
        if not isinstance(key, str) or not key or key in seen:
            raise InvalidCheckout("Invalid fulfillment selection")
        options = [o for o in offered if o.get("id") == key]
        if len(options) != 1 or (kind is not None and options[0]["type"] != kind):
            raise InvalidCheckout("Unknown fulfillment option")
        seen.add(key)
        ids = details.get("item_ids", [])
        if not isinstance(ids, list) or ("item_ids" in details and not ids):
            raise InvalidCheckout("Expected item IDs for fulfillment")
        for item in ids:
            if not isinstance(item, str) or item not in known or item in allocated:
                raise InvalidCheckout("An item must exist and may only be assigned once")
            allocated.add(item)
        selected.append({"type": options[0]["type"], "optionId": key, "itemIds": ids.copy()})
    return selected


def _quantity(item):
    if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"]:
        raise InvalidCheckout("Missing line ID")
    n = item.get("quantity")
    if (type(n) is not int and type(n) is not float) or not 1 <= n <= 1000 or n != int(n):
        raise InvalidCheckout("Expected integer quantity from 1 to 1000")
    return item["id"], int(n)


_COMPLETE_TOOL = "acp__checkout_complete"


def _expired(session: dict, now: int) -> bool:
    return now >= round(datetime.fromisoformat(session["expires_at"]).timestamp() * 1000)


def _credentials(data: object) -> tuple[str, str] | None:
    if not isinstance(data, dict):
        return None
    handler_id = data.get("handler_id")
    if not isinstance(handler_id, str) or not handler_id:
        return None

    # The legacy token can confirm an instrument, never repair an incomplete one.
    if "instrument" in data:
        instrument = data["instrument"]
        credential = instrument.get("credential") if isinstance(instrument, dict) else None
        token = credential.get("token") if isinstance(credential, dict) else None
    else:
        token = data.get("token")
    if not isinstance(token, str) or not token.strip() or data.get("token", token) != token:
        return None
    return handler_id, token


def _read_mandates(raw: object, record: dict, required: bool) -> dict | JSONResponse | None:
    mandates = None
    if isinstance(raw, dict) and all(isinstance(raw.get(k), str) for k in ("checkout", "payment")):
        if not record.get("checkoutJwt"):
            return _err(500, "checkout_not_signed", "The merchant has no signed checkout")
        if raw.get("checkout_jwt", record["checkoutJwt"]) != record["checkoutJwt"]:
            return _err(400, "checkout_mismatch", "The mandates are bound to a different checkout")
        mandates = {
            "checkout": raw["checkout"],
            "payment": raw["payment"],
            "checkoutJwt": record["checkoutJwt"],
        }
        for k, key in (("open_checkout", "openCheckout"), ("open_payment", "openPayment")):
            if isinstance(raw.get(k), list):
                mandates[key] = raw[k]
    elif required:
        return _err(
            400,
            "ap2_mandate_required",
            "This merchant requires AP2 Checkout and Payment Mandates",
            "$.mandates",
        )
    return mandates


@dataclass(slots=True, repr=False)
class _Payment:
    """The token is for merchant callbacks only. Never persist it in the session."""

    handler_id: str
    token: str
    method: str
    total: Money
    mandates: dict | None

    def token_input(self, principal: Principal, session: dict) -> dict:
        return {
            "handlerId": self.handler_id,
            "token": self.token,
            "principalId": principal.id,
            "amount": deepcopy(self.total),
            "session": deepcopy(session),
        }


class _Completion:
    """One locked checkout revision. The HTTP idempotency key can change between retries."""

    def __init__(
        self, surface: AcpSurface, principal: Principal, record: dict, lease: CheckoutLease
    ):
        self.surface = surface
        self.principal = principal
        self.record = record
        self.lease = lease
        self.session = record["session"]
        self.recovering = self.session["status"] == "complete_in_progress"
        attempt = record.get("paymentAttempt", 0)
        self.key = f"acp:{self.session['id']}:r{record['revision']}" + (
            f":a{attempt}" if attempt else ""
        )

    async def run(self, gateway: AgentGateway, body: dict) -> dict | JSONResponse:
        if self.session["status"] == "completed":
            return self.record
        if self.session["status"] == "canceled":
            return _err(409, "session_canceled", "The checkout was canceled")

        payment = await self._prepare(body)
        if isinstance(payment, JSONResponse):
            return payment
        if self.recovering and _expired(self.session, self.surface.now()):
            error = await self._check_recovery(payment)
            if error is not None:
                return error

        previous = self.session["status"]
        self.session.update(status="complete_in_progress", updated_at=stamp(self.surface.now()))
        await self._save()
        await self.lease.check()
        try:
            outcome = await self._dispatch(payment)
        except Exception as error:
            _report("payment", error, self.session["id"], self.key, payment.token)
            self.session["status"] = await self._retry_status(
                "ready_for_payment" if self.recovering else previous
            )
            if self.session["status"] != "complete_in_progress":
                await self._save()
            return _err(502, "payment_engine_error", "The payment could not be processed")
        await self.lease.check()
        self.session["links"] = []
        response = await self._apply_outcome(outcome, payment.total)
        if response is not None:
            return response
        return await self._fulfill(gateway, payment, outcome["receipt"]["operationId"])

    async def _prepare(self, body: dict) -> _Payment | JSONResponse:
        credentials = _credentials(body.get("payment_data"))
        if credentials is None:
            return _err(
                400,
                "missing_payment_data",
                "Expected handler_id and payment token",
                "$.payment_data",
            )
        handler_id, token = credentials
        handler = next((h for h in self.surface.merchant.handlers() if h["id"] == handler_id), None)
        if handler is None:
            return _err(400, "unsupported_handler", "Unknown payment handler")
        method = (
            await invoke(self.surface.method, handler) if self.surface.method else handler["id"]
        )
        if not isinstance(method, str) or not method.strip():
            return _err(400, "unsupported_handler", "The payment handler is not mapped")
        if "buyer" in body:
            if self.recovering and body["buyer"] != self.session.get("buyer"):
                return _err(400, "invalid_buyer", "The buyer cannot change during recovery")
            self.session["buyer"] = body["buyer"]

        mandates = _read_mandates(
            body.get("mandates"), self.record, self.surface.engine.requires_ap2
        )
        if isinstance(mandates, JSONResponse):
            return mandates
        payment = _Payment(
            handler_id=handler["id"],
            token=token,
            method=method,
            total=money(_total(self.session["totals"]), self.surface.fmt),
            mandates=mandates,
        )
        if not self.record.get("redemption") and (
            validate_token := getattr(self.surface.merchant, "validate_token", None)
        ):
            try:
                await invoke(validate_token, payment.token_input(self.principal, self.session))
            except Exception:
                return _err(
                    400, "invalid_payment_token", "The payment token is invalid for this checkout"
                )
        return payment

    async def _save(self) -> None:
        await self.surface.save(self.record, self.lease)

    async def _attempt_state(self) -> str:
        return await self.surface.engine.attempt_state(self.principal, self.key, _COMPLETE_TOOL)

    async def _check_recovery(self, payment: _Payment) -> JSONResponse | None:
        # A lock alone cannot justify payment after expiry. A failed read must
        # leave the checkout locked without starting a new payment.
        try:
            state = await self._attempt_state()
        except Exception as error:
            _report("recovery", error, self.session["id"], self.key, payment.token)
            return _err(502, "payment_engine_error", "The payment could not be processed")
        if state != "in-progress":
            self.session["status"] = "expired"
            await self._save()
            return _err(409, "session_expired", "The checkout expired before payment")
        return None

    async def _retry_status(self, normal: str = "ready_for_payment") -> str:
        try:
            state = await self._attempt_state()
        except Exception:
            return "complete_in_progress"
        if state == "in-progress":
            return "complete_in_progress"
        if state == "failed":
            self.record["paymentAttempt"] = self.record.get("paymentAttempt", 0) + 1
        return normal

    async def _mark(
        self, code: str, content: str, status: str = "complete_in_progress", **details
    ) -> None:
        self.session.update(
            status=status,
            updated_at=stamp(self.surface.now()),
            messages=[
                dict(type="error", code=code, content_type="plain", content=content, **details)
            ],
        )
        await self._save()

    async def _dispatch(self, payment: _Payment) -> dict:
        return await self.surface.engine.pay(
            self.principal,
            action="checkout:complete",
            merchant=self.surface.merchant.name,
            items=[
                {
                    "id": line["id"],
                    "quantity": line["quantity"],
                    "unit": money(line["unit_amount"], self.surface.fmt),
                }
                for line in self.session["line_items"]
            ],
            total=payment.total,
            idempotency_key=self.key,
            tool=_COMPLETE_TOOL,
            method=payment.method,
            mandates=payment.mandates,
            description=f"ACP checkout {self.session['id']} revision {self.record['revision']}",
        )

    async def _apply_outcome(self, out: dict, total: Money) -> JSONResponse | None:
        if out["result"] == "needs-approval":
            url = out["approvalUrl"]
            await self._mark(
                "approval_required",
                f"A human must approve this payment at {url} - then retry complete with the same Idempotency-Key.",
                "pending_approval",
                resolution="requires_buyer_review",
            )
            return JSONResponse(_body(self.record), 202, headers={"Location": url})
        if out["result"] == "needs-reconcile":
            await self._mark(
                "intervention_required",
                f"The payment outcome is unknown (operation {out['operationId']}). It will be reconciled before any new payment; do not pay again.",
            )
            return JSONResponse(_body(self.record), 409)
        if out["result"] == "declined":
            await self._mark("payment_declined", out["note"], await self._retry_status())
            is_ap2 = out["note"].startswith("AP2:")
            return _err(
                400 if is_ap2 else 402,
                "ap2_mandate_rejected" if is_ap2 else "payment_declined",
                out["note"],
            )
        if out["result"] == "failed":
            await self._mark("invalid", out["note"], await self._retry_status())
            return _err(502, "payment_failed", out["note"])
        if out["receipt"]["status"] == "refunded":
            await self._mark(
                "payment_declined", "The payment was refunded. No order was created.", "canceled"
            )
            return _err(409, "payment_refunded", "The payment was refunded. No order was created.")
        if out["receipt"].get("total") != total:
            await self._mark(
                "intervention_required",
                "The payment amount does not match the checkout total. "
                "Reconcile before fulfilling this order. Do not pay again.",
            )
            return JSONResponse(_body(self.record), 409)
        return None

    async def _fulfill(
        self, gateway: AgentGateway, payment: _Payment, op: str
    ) -> dict | JSONResponse:
        if not self.record.get("redemption"):
            try:
                redemption = await invoke(
                    self.surface.merchant.redeem_token,
                    payment.token_input(self.principal, self.session),
                )
                if not isinstance(redemption.get("reference"), str) or not redemption["reference"]:
                    raise ValueError()
                self.record["redemption"] = {"reference": redemption["reference"]}
            except Exception as error:
                _report("redemption", error, self.session["id"], op, payment.token)
                await self._mark(
                    "intervention_required",
                    f"Payment succeeded ({op}) but the payment token could not be redeemed. Retry complete to recover.",
                )
                return _err(500, "redemption_failed", "The payment token could not be redeemed")
            await self._save()
        if not self.record.get("order"):
            await self.lease.check()
            try:
                order = await invoke(
                    self.surface.merchant.create_order,
                    {
                        "session": deepcopy(self.session),
                        "payment": {
                            "reference": self.record["redemption"]["reference"],
                            "operationId": op,
                        },
                    },
                )
                if not order.get("id"):
                    raise ValueError()
                self.record["order"] = order
            except Exception as error:
                _report("order", error, self.session["id"], op, payment.token)
                await self._mark(
                    "intervention_required",
                    f"Payment succeeded ({op}) but the order could not be created. Recover with the same Idempotency-Key.",
                )
                return _err(500, "order_failed", "The order could not be created")
        self.session.update(
            status="completed", messages=[], links=[], updated_at=stamp(self.surface.now())
        )
        await self._save()
        await gateway.emit("tool_call", tool=_COMPLETE_TOOL, agent=self.principal.name, ok=True)
        return self.record


class AcpSurface:
    """Register only through mount_acp. Use a dedicated state namespace per merchant."""

    def __init__(
        self,
        engine: PaymentsEngine,
        merchant: AcpMerchantHost,
        store: StateStore,
        *,
        method=None,
        require_ap2=False,
        now=now_ms,
        session_ttl_seconds=86400,
        idempotency_ttl_seconds=86400,
    ):
        if require_ap2 and not engine.requires_ap2:
            raise ValueError("AP2 verification required on the engine")
        if session_ttl_seconds <= 0 or idempotency_ttl_seconds <= 0:
            raise ValueError("Invalid checkout retention")
        self.engine, self.merchant, self.store = engine, merchant, store
        self.method, self.now = method, now
        self.ttl, self.retention = session_ttl_seconds, idempotency_ttl_seconds
        if not all(callable(getattr(store, k, None)) for k in ("add", "compare_and_set")):
            raise ValueError("ACP requires atomic add and compare_and_set")
        self.fmt = money_format(merchant.currency, minor_digits(merchant.currency))

    async def load(self, ident):
        return await self.store.get("acp:session:" + ident)

    async def save(self, record, lease=None):
        if (
            len(
                json.dumps(
                    record, ensure_ascii=False, separators=(",", ":"), allow_nan=False
                ).encode()
            )
            > 1_048_576
        ):
            raise InvalidCheckout("Checkout exceeds the session size limit")
        key = "acp:session:" + record["session"]["id"]
        ttl = (
            max(self.ttl, 86400)
            if record["session"]["status"] == "complete_in_progress"
            else self.ttl
        )
        if lease is None:
            return await self.store.set(key, record, ttl)
        await lease.check()
        snapshot = deepcopy(record)
        if lease.expected is None:
            won = await self.store.add(key, snapshot, ttl)
        else:
            won = await self.store.compare_and_set(key, lease.expected, snapshot, ttl)
        if not won:
            raise LeaseLost()
        lease.expected = snapshot

    async def _price(self, items, offered, choices):
        if not isinstance(items, list) or not 1 <= len(items) <= 500:
            raise InvalidCheckout("Expected between one and 500 items")
        wanted = [_quantity(i) for i in items]
        selected = _selections(choices, offered, {i for i, _ in wanted})
        lines = await invoke(
            self.merchant.line_items, [{"id": i, "quantity": q} for i, q in wanted]
        )
        if sorted(map(_quantity, lines)) != sorted(wanted):
            raise ValueError("Different basket")
        for line in lines:
            money(line["unit_amount"], self.fmt)
        calculator = self.merchant.totals
        try:
            inspect.signature(calculator).bind(lines, selected)
        except (ValueError, TypeError):
            if selected and len(offered) != 1:
                raise InvalidCheckout("The merchant cannot price that fulfillment choice") from None
            totals = await invoke(calculator, deepcopy(lines))
        else:
            totals = await invoke(calculator, deepcopy(lines), selected)
        subtotal = sum(line["unit_amount"] * line["quantity"] for line in lines)
        tax, ship, discount = [
            money(totals.get(k, 0), self.fmt)["minor"] for k in ("tax", "shipping", "discount")
        ]
        amount = assert_money(money(totals["total"], self.fmt))["minor"]
        if (
            totals["currency"] != self.merchant.currency
            or money(subtotal, self.fmt)["minor"] != totals["subtotal"]
            or subtotal + tax + ship - discount != amount
        ):
            raise ValueError("Inconsistent totals")
        priced = []
        for line in lines:
            n = line["unit_amount"] * line["quantity"]
            p = {
                "id": line["id"],
                "item": {"id": line["id"]},
                "quantity": line["quantity"],
                "unit_amount": line["unit_amount"],
                "totals": [
                    _line("items_base_amount", "Item(s) total", n),
                    _line("total", "Total", n),
                ],
            }
            if "name" in line:
                p["name"] = line["name"]
            priced.append(p)
        amounts = [_line("items_base_amount", "Item(s) total", subtotal)]
        if discount:
            amounts.append(_line("discount", "Discount", -discount))
        amounts.append(_line("subtotal", "Subtotal", subtotal - discount))
        if ship:
            amounts.append(_line("fulfillment", "Fulfillment", ship))
        if tax:
            amounts.append(_line("tax", "Tax", tax))
        amounts.append(_line("total", "Total", amount))
        return priced, amounts

    async def _quote(self, rec, body, create, lease):
        session = rec["session"]
        try:
            items = body.get("line_items", session.get("line_items"))
            choices = body.get(
                "selected_fulfillment_options", session.get("selected_fulfillment_options", [])
            )
            lines, totals = await self._price(items, session["fulfillment_options"], choices)
            if not create and (
                session["line_items"] != lines
                or session["totals"] != totals
                or session.get("selected_fulfillment_options", []) != choices
            ):
                rec["revision"] += 1
                rec.pop("paymentAttempt", None)
                rec.pop("order", None)
                session.update(
                    links=[],
                    messages=[
                        {
                            "type": "warning",
                            "code": "price_change",
                            "content_type": "plain",
                            "content": "The total changed: a previous approval or payment attempt no longer applies to these terms.",
                        }
                    ],
                )
            for k in ("buyer", "fulfillment_details"):
                if k in body and (not create or body[k] is not None):
                    session[k] = body[k]
            if "selected_fulfillment_options" in body:
                session["selected_fulfillment_options"] = body["selected_fulfillment_options"]
            session.update(
                line_items=lines,
                totals=totals,
                updated_at=stamp(rec["createdAt"] if create else self.now()),
                status="ready_for_payment" if self.merchant.handlers() else "not_ready_for_payment",
            )
            signer = getattr(self.merchant, "sign_checkout", None)
            rec.pop("checkoutJwt", None)
            if signer:
                terms = {
                    "id": session["id"],
                    "merchant": self.merchant.name,
                    "currency": session["currency"],
                    "revision": rec["revision"],
                    "total": _total(totals),
                    "line_items": [
                        {
                            "id": line["id"],
                            "quantity": line["quantity"],
                            "unit_amount": line["unit_amount"],
                            "subtotal": line["quantity"] * line["unit_amount"],
                        }
                        for line in lines
                    ],
                }
                rec["checkoutJwt"] = await invoke(signer, terms)
        except InvalidCheckout as error:
            return _err(400, "invalid_checkout", str(error))
        except Exception as error:
            _report("prepare", error, session["id"])
            return _err(
                400,
                "invalid_checkout",
                "The merchant could not price or sign the requested checkout",
            )
        await self.save(rec, lease)
        return None

    async def _create(self, owner, body, lease):
        if not isinstance(body.get("line_items"), list):
            return _err(400, "missing_line_items", "line_items is required", "$.line_items")
        ts = self.now()
        session = {
            "id": "cs_" + str(uuid4()),
            "protocol": {"version": ACP_SNAPSHOT},
            "currency": self.merchant.currency,
            "fulfillment_options": getattr(self.merchant, "fulfillment_options", list)(),
            "messages": [],
            "links": [],
            "capabilities": {"payment": {"handlers": self.merchant.handlers()}},
            "created_at": stamp(ts),
            "expires_at": stamp(ts + self.ttl * 1000),
        }
        if body.get("metadata") is not None:
            session["metadata"] = body["metadata"]
        rec = {"session": session, "principalId": owner, "revision": 1, "createdAt": ts}
        err = await self._quote(rec, body, True, lease)
        return err or rec

    async def _change(self, gateway, principal, action, rec, body, lease):
        s = rec["session"]
        if s["status"] not in (
            "completed",
            "canceled",
            "complete_in_progress",
        ) and _expired(s, self.now()):
            s["status"] = "expired"
            await self.save(rec, lease)
            return _err(409, "session_expired", f"Checkout session '{s['id']}' expired")
        if action == "complete":
            return await _Completion(self, principal, rec, lease).run(gateway, body)
        if s["status"] == "complete_in_progress":
            return _err(
                409, "payment_in_progress", "A payment is in progress or awaiting reconciliation"
            )
        if action == "cancel":
            if s["status"] == "completed":
                return _err(
                    409,
                    "session_completed",
                    "The checkout already completed; a refund is a separate operation",
                )
            if s["status"] != "canceled":
                s.update(status="canceled", updated_at=stamp(self.now()))
                await self.save(rec, lease)
            return rec
        if s["status"] in ("completed", "canceled"):
            return _err(409, "session_closed", "The checkout is closed")
        err = await self._quote(rec, body, False, lease)
        return err or rec

    async def _owned(self, uid, ident):
        rec = await self.load(ident)
        return rec if rec and rec["principalId"] == uid else None

    async def handle(self, gateway, req, principal, prefix):
        version = req.headers.get("api-version")
        if not version:
            return _err(400, "api_version_required", "API-Version header is required")
        if version not in ACP_SUPPORTED_VERSIONS:
            return _err(400, "unsupported_api_version", "Unsupported API-Version")
        raw = req.scope.get("raw_path") or b""
        from urllib.parse import unquote

        try:
            unquote(raw.decode("ascii"), errors="strict")
        except UnicodeError:
            return _err(400, "invalid_session_id", "Malformed session id")
        if b"%2f" in raw.lower():
            return _err(400, "invalid_session_id", "Malformed session id")
        route = req.scope["path"][len(gateway.path(prefix)) :].lstrip("/")
        ident, sep, suffix = route.partition("/")
        action = suffix if sep else "update" if ident else "create"
        if req.method == "GET":
            if not ident or sep:
                return _err(400, "invalid_session_id", "A single checkout session id is required")
            action = "get"
        elif sep and suffix not in ("cancel", "complete"):
            return _err(404, "unknown_endpoint", "Unknown checkout session endpoint")
        if req.method == "POST":
            idem = req.headers.get("idempotency-key", "").strip()
            if not idem:
                return _err(400, "idempotency_key_required", "Idempotency-Key header is required")
            if len(idem) > 255:
                return _err(
                    400, "idempotency_key_invalid", "Idempotency-Key is longer than 255 characters"
                )
            try:
                data = await req.body()
                if len(data) > 1_048_576:
                    return _err(400, "invalid_checkout", "Checkout exceeds the size limit")
                body = strict_json(data)
                if not isinstance(body, dict):
                    raise ValueError()
                if "buyer" in body and not isinstance(body["buyer"], dict):
                    return _err(400, "invalid_buyer", "Expected a buyer object")
                digest = hash_arguments(body)
            except (ValueError, RecursionError, TypeError, OverflowError):
                return _err(400, "invalid_json", "Expected a JSON body")
        if "payments:pay" not in principal.scopes and (
            action == "complete" or "payments:read" not in principal.scopes
        ):
            return _err(403, "insufficient_scope", "This payment scope is required")
        uid = principal.id
        missing = _err(404, "checkout_session_not_found", f"No checkout session '{ident}'")
        if action == "get":
            rec = await self._owned(uid, ident)
            return JSONResponse(_body(rec)) if rec else missing

        async def mutation():
            key = (
                "acp:v2:idem:"
                + hash_arguments([uid, action, ident])
                + ":"
                + quote(idem, safe="~()*!.'-_")
            )

            def replay(saved):
                if not saved or saved.get("processing") or saved.get("status") == "released":
                    return _busy()
                if saved.get("requestHash") != digest:
                    return _err(
                        422,
                        "idempotency_conflict",
                        "Idempotency-Key has already been used with a different request body",
                    )
                return JSONResponse(
                    saved["body"],
                    saved["status"],
                    headers={**saved["headers"], "Idempotent-Replayed": "true"},
                )

            prior = await self.store.get(key)
            if prior and prior.get("status") != "released":
                return replay(prior)
            request = await CheckoutLease.acquire(
                self.store, key, processing=True, requestHash=digest, at=self.now()
            )
            if not request:
                return replay(await self.store.get(key))
            lease = None
            try:
                if action == "create":
                    result = await self._create(uid, body, request)
                else:
                    if not await self._owned(uid, ident):
                        return missing
                    lease = await CheckoutLease.acquire(
                        self.store, "acp:mutation:" + ident, active=True
                    )
                    if not lease:
                        return _err(
                            409,
                            "payment_in_progress",
                            "Another operation on this checkout is in progress",
                        )
                    rec = await self._owned(uid, ident)
                    if not rec:
                        return missing
                    lease.expected = deepcopy(rec)
                    result = await self._change(gateway, principal, action, rec, body, lease)
                headers = {}
                if isinstance(result, JSONResponse):
                    if result.status_code != 409:
                        return result
                    content = json.loads(bytes(result.body))
                    if content.get("code") != "session_expired":
                        return result
                    status = 409
                else:
                    status = 201 if action == "create" else 200
                    content = _body(result)
                    if status == 201:
                        headers = {"Idempotency-Key": idem}
                        if req.headers.get("request-id"):
                            headers["Request-Id"] = req.headers["request-id"]
                row = {
                    "requestHash": digest,
                    "status": status,
                    "body": content,
                    "headers": headers,
                    "createdAt": self.now(),
                }
                if action != "create":
                    row["revision"] = rec["revision"]
                await request.finish(row, self.retention)
                return JSONResponse(content, status, headers=headers)
            except LeaseLost:
                return _busy()
            except InvalidCheckout as error:
                return _err(400, "invalid_checkout", str(error))
            finally:
                if lease:
                    await lease.release()
                await request.release()

        return await gateway._finish_write(mutation())


def mount_acp(
    gateway: AgentGateway,
    *,
    engine: PaymentsEngine,
    merchant: AcpMerchantHost,
    store: StateStore,
    prefix="/checkout_sessions",
    **options,
):
    """Mount create/get/update/cancel/complete on the native HTTP gateway."""
    surface = AcpSurface(engine, merchant, store, **options)

    async def handler(req, principal):
        return await surface.handle(gateway, req, principal, prefix)

    for verb, path in (("POST", prefix), ("POST", prefix + "/*"), ("GET", prefix + "/*")):
        gateway.route(verb, path, authenticated=True)(handler)
    return surface

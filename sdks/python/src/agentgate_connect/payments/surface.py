"""The same merchant policy and provider for HTTP checkout and explicit MCP calls."""

from __future__ import annotations

from typing import Protocol

from starlette.responses import JSONResponse

from ..gateway import AgentGateway, invoke
from .engine import PaymentsEngine
from .money import assert_money, format_money, money, require_payment_scope


class InvalidQuote(ValueError):
    """An input or pricing message safe for the caller."""


class PriceResolver(Protocol):
    def price(self, item_id: str, quantity: int): ...
    def revision(self): ...


class CatalogPrice:
    def __init__(self, entries: dict, revision="1"):
        self.entries = {k: assert_money(v, allow_zero=True) for k, v in entries.items()}
        self._revision = revision

    def price(self, item_id, quantity):
        if item_id not in self.entries:
            raise InvalidQuote(f"Unknown item '{item_id}'")
        unit = self.entries[item_id]
        return money(unit["minor"] * quantity, unit["format"])

    def revision(self):
        return self._revision


def catalog_price(entries, revision="1"):
    return CatalogPrice(entries, revision)


def _public(outcome):
    data = dict(outcome)
    if r := data.get("receipt"):
        data["receipt"] = {k: v for k, v in r.items() if k != "principalId"}
    return data


def _bad(message, status=400):
    return JSONResponse({"error": str(message).encode("utf-8", "replace").decode("utf-8")}, status)


def _text(message):
    return {"content": [{"type": "text", "text": message}], "isError": True}


def _present(result):
    kind = result["result"]
    if kind in ("paid", "already-paid"):
        r = _public(result)["receipt"]
        verb = "Paid" if kind == "paid" else "Already paid"
        line = (
            f"{verb}: {format_money(r['total'])} to {r['payee']}. Receipt {r['supportReference']}."
        )
        return {
            "content": [{"type": "text", "text": line}],
            "_meta": {"org.paymentauth/receipt": r},
        }
    if kind == "needs-approval":
        return _text(
            f"Approval required: {result['approvalUrl']} (then retry with the same idempotencyKey). Fingerprint {result['fingerprint'][:16]}."
        )
    if kind == "needs-reconcile":
        return _text(f"Outcome unknown for {result['operationId']}: reconcile before paying again.")
    return _text(("Not paid: " if kind == "declined" else "Payment failed: ") + result["note"])


class PaymentsSurface:
    def __init__(self, engine: PaymentsEngine, merchant: str, price: PriceResolver):
        self.engine, self.merchant, self.price = engine, merchant, price

    async def quote(self, item_id: str, quantity: int):
        if type(quantity) is float and quantity.is_integer() and 1 <= quantity <= 1000:
            quantity = int(quantity)
        if type(quantity) is not int or not 1 <= quantity <= 1000:
            raise InvalidQuote("quantity must be an integer 1-1000")
        unit = assert_money(await invoke(self.price.price, item_id, 1), allow_zero=True)
        total = assert_money(await invoke(self.price.price, item_id, quantity), allow_zero=True)
        if unit["minor"] * quantity != total["minor"] or unit["format"] != total["format"]:
            raise InvalidQuote(
                "price resolver returned a total that is not unit x quantity (no rounding allowed)"
            )
        return {"unit": unit, "total": total, "revision": str(await invoke(self.price.revision))}

    async def _buy(self, body, principal, tool, is_mcp):
        item, key = body.get("item"), body.get("idempotencyKey")
        if (
            not isinstance(item, str)
            or not item.strip()
            or not isinstance(key, str)
            or not key.strip()
            or len(key) > 255
        ):
            raise InvalidQuote("item and idempotencyKey are required")
        method = None if is_mcp else body.get("method")
        if not is_mcp and "method" in body:
            if not isinstance(method, str) or not method.strip():
                raise InvalidQuote("Invalid payment method")
            try:
                self.engine.method(method)
            except ValueError as error:
                raise InvalidQuote("Invalid payment method") from error
        n = 1 if body.get("quantity") is None else body["quantity"]
        q = await self.quote(item, n)
        if not q["total"]["minor"]:
            raise InvalidQuote("Payment requires a positive total")
        n = int(n)
        return await self.engine.pay(
            principal,
            action="checkout:pay",
            merchant=self.merchant,
            items=[{"id": item, "quantity": n, "unit": q["unit"]}],
            total=q["total"],
            idempotency_key=key,
            method=method,
            tool=tool,
            description=None if is_mcp else f"{n} x {item}",
        )


def mount_payments(
    gateway: AgentGateway,
    *,
    engine: PaymentsEngine,
    merchant: str,
    price: PriceResolver,
    mcp_tool: str | bool = True,
) -> PaymentsSurface:
    """Opt into /payments/quote, pay, reconcile and receipts. MCP requires payments:pay."""
    surface = PaymentsSurface(engine, merchant, price)

    def route(verb, path, action):
        def add(fn):
            @gateway.route(verb, "/payments/" + path, authenticated=True)
            async def handler(req, principal):
                try:
                    require_payment_scope(principal.scopes, action)
                except PermissionError as e:
                    return _bad(e, 403)
                body = {}
                if verb == "POST":
                    try:
                        data = await req.json()
                        # Reject unpaired surrogates and non-finite floats before
                        # any store or provider sees an invalid JSON value.
                        import json

                        json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
                        if isinstance(data, dict):
                            body = data
                    except (ValueError, UnicodeError, RecursionError):
                        return _bad("Expected a JSON body")
                work = fn(req, principal, body)
                return await gateway._finish_write(work) if verb == "POST" else await work

            return handler

        return add

    @route("GET", "quote", "quote")
    async def preview(req, _, body):
        item = req.query_params.get("item")
        if not item:
            return _bad("item is required")
        try:
            n = int(req.query_params.get("quantity", "1"))
        except ValueError:
            return _bad("quantity must be an integer 1-1000")
        try:
            return JSONResponse(
                dict(item=item, quantity=n, action="preview", **(await surface.quote(item, n)))
            )
        except InvalidQuote as exc:
            return _bad(exc)

    @route("POST", "pay", "pay")
    async def post(_, principal, body):
        try:
            out = await surface._buy(body, principal, "payments__pay", False)
        except InvalidQuote as exc:
            return _bad(exc)
        status = {
            "paid": 200,
            "already-paid": 200,
            "needs-approval": 202,
            "needs-reconcile": 409,
            "declined": 403,
        }.get(out["result"], 502)
        await gateway.emit(
            "tool_call", tool="payments__pay", agent=principal.name, ok=status == 200
        )
        return JSONResponse(_public(out), status)

    @route("GET", "receipts/*", "read")
    async def receipt(req, principal, body):
        ident = req.scope["path"].partition(gateway.path("/payments/receipts/"))[2].lstrip("/")
        if not ident:
            return _bad("operationId is required")
        row = await engine.journal.get(ident)
        r = await engine.receipt(ident)
        if ((row or r) or {}).get("principalId") != principal.id:
            return _bad("This receipt belongs to another user", 403)
        return (
            JSONResponse(_public({"receipt": r})["receipt"])
            if r
            else _bad("No receipt for that operation", 404)
        )

    @route("POST", "reconcile", "read")
    async def reconcile(_, principal, body):
        ident = body.get("operationId")
        if not isinstance(ident, str) or not ident.strip():
            return _bad("operationId is required")
        row = await engine.journal.get(ident)
        if not row:
            return _bad("Unknown operation", 404)
        if row["principalId"] != principal.id:
            return _bad("This operation belongs to another user", 403)
        out = await engine.reconcile(ident)
        return JSONResponse(_public(out), 202 if out["result"] == "still-unknown" else 200)

    if mcp_tool is not False:
        name = mcp_tool if isinstance(mcp_tool, str) else "payments__pay"

        @gateway.tool(
            name,
            description="Pay for one item through the gateway payment engine (same policy, approval, budget and journal as the HTTP endpoint).",
            scopes=("payments:pay",),
            input_schema={
                "type": "object",
                "required": ["item", "idempotencyKey"],
                "properties": {
                    "item": {"type": "string"},
                    "quantity": {"type": "number"},
                    "idempotencyKey": {"type": "string", "maxLength": 255},
                },
            },
        )
        async def mcp(args, ctx):
            try:
                require_payment_scope(ctx.principal.scopes, "pay")
            except PermissionError as exc:
                return _text(str(exc))
            return _present(
                await gateway._finish_write(surface._buy(args, ctx.principal, name, True))
            )

    return surface

"""Exact minor units, merchant terms, and atomic reservations for payments."""
from __future__ import annotations

import asyncio
import math
import re
import time
from datetime import datetime, timezone
from typing import Any, Callable, Iterable, NotRequired, TypedDict

from ..operations import hash_arguments
from ..state import StateStore


class MoneyFormat(TypedDict):
    code: str
    decimals: int
    network: NotRequired[str]


class Money(TypedDict):
    minor: int
    format: MoneyFormat


def money_format(code: str, decimals: int, network: str | None = None) -> MoneyFormat:
    if not isinstance(code, str) or not re.fullmatch(r"[A-Z][A-Z0-9]{1,15}", code):
        raise ValueError("Invalid money code")
    if type(decimals) is not int or not 0 <= decimals <= 18:
        raise ValueError("Invalid currency precision")
    fmt: MoneyFormat = dict(code=code, decimals=decimals)
    if network is not None:
        if not isinstance(network, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9:._-]*", network):
            raise ValueError("Invalid currency network")
        fmt["network"] = network
    return fmt


def money(minor: int, fmt: MoneyFormat) -> Money:
    if type(minor) is not int or not 0 <= minor <= 9007199254740991 or not isinstance(fmt, dict):
        raise ValueError("Expected nonnegative, interoperable integer minor units")
    return dict(minor=minor, format=money_format(fmt.get("code"), fmt.get("decimals"), fmt.get("network")))


def assert_money(value: Any, *, allow_zero=False, max_minor: int | None = None) -> Money:
    if not isinstance(value, dict):
        raise ValueError("Expected a Money object")
    result = money(value.get("minor"), value.get("format"))
    if not allow_zero and not result["minor"]:
        raise ValueError("Amount must be greater than zero")
    if max_minor is not None and result["minor"] > max_minor:
        raise ValueError("Amount exceeds the allowed maximum")
    return result


def add_money(a: Money, b: Money) -> Money:
    first, second = (assert_money(v, allow_zero=True) for v in [a,b])
    if first["format"] != second["format"]:
        raise ValueError("Currencies must match exactly")
    return money(first["minor"] + second["minor"], first["format"])


def parse_money(text: str, fmt: MoneyFormat) -> Money:
    match = re.fullmatch(r"([0-9]+)(?:\.([0-9]+))?", text.strip())
    if not match:
        raise ValueError("Malformed or negative amount")
    scale = money(0,fmt)["format"]["decimals"]
    frac = match.group(2) or ""
    if len(frac) > scale:
        raise ValueError("Excess decimal places")
    digits = (match.group(1) + frac.ljust(scale, "0")).lstrip("0")
    if len(digits)>16:
        raise ValueError("Amount too large")
    return money(int(digits or "0"),fmt)


def format_money(value: Money) -> str:
    item = assert_money(value, allow_zero=True)
    fmt = item["format"]
    scale = fmt["decimals"]
    digits = str(item["minor"]).zfill(scale+1)
    amount = digits[:-scale]+"."+digits[-scale:] if scale else digits
    return amount + " " + fmt["code"] + (f" ({fmt['network']})" if fmt.get("network") else "")


def money_to_json(value: Money) -> dict:
    m = assert_money(value, allow_zero=True)
    return dict(minor=m["minor"], **m["format"])


SPENDING_ACTIONS = frozenset(("authorize", "pay", "capture", "refund"))
_ACTIONS = SPENDING_ACTIONS | {"read", "quote", "cancel"}


def payment_scope(action: str) -> str:
    if action not in _ACTIONS:
        raise ValueError("Unknown payment action")
    return "payments:" + action


def actions_from_scopes(scopes: Iterable[str]) -> set[str]:
    actions = {v[9:] for v in scopes if v.startswith("payments:") and v[9:] in _ACTIONS}
    if "read" in actions:
        actions.add("quote")
    return actions


def require_payment_scope(scopes: Iterable[str], action: str) -> None:
    if action not in actions_from_scopes(scopes):
        raise PermissionError(f"Missing scope {payment_scope(action)} (a {action} grant does not follow from any other)")


def terms_fingerprint(terms: dict) -> str:
    """Canonical SHA-256 digest shared with all AgentGate payment engines."""
    return hash_arguments(dict(
        merchant=terms["merchant"], action=terms["action"],
        items=[dict(id=x["id"], quantity=x["quantity"], unit=money_to_json(assert_money(x["unit"]))) for x in terms["items"]],
        total=money_to_json(assert_money(terms["total"])), currency=terms["currency"],
        expiresAt=terms.get("expiresAt"), method=terms.get("method"), metadata=terms.get("metadata") or {},
    ))


def now_ms():
    return time.time_ns() // 1_000_000


def stamp(ms):
    return datetime.fromtimestamp(ms/1000,timezone.utc).isoformat(timespec="milliseconds").replace("+00:00","Z")


class BudgetExceededError(ValueError):
    """The reservation conflicts with the host's limits or an existing hold."""


class SpendBudget:
    """Coordinate holds across workers. Limits are shared across the store namespace."""
    def __init__(self, store: StateStore, limits: Iterable[dict], *, prefix="payments:budget:", now: Callable[[], int] = now_ms,
                 allow_unconfigured_currencies=False):
        self.store, self.prefix, self.now = store, prefix, now
        self.limits = {}
        self.allow_other = allow_unconfigured_currencies
        for entry in limits:
            currency = entry["currency"]
            fmt = money_format(currency,entry["decimals"])
            if currency in self.limits or type(entry.get("windowSeconds",86400)) is not int or entry.get("windowSeconds",86400) < 1:
                raise ValueError("Invalid or duplicate spend window")
            for cap in ("perOperation","perWindow"):
                if cap in entry:
                    money(entry[cap],fmt)
            self.limits[currency] = dict(entry)

    def _limit(self, currency):
        if currency not in self.limits and self.limits and not self.allow_other:
            raise BudgetExceededError(f"No budget is configured for {currency}; add a limit or set allowUnconfiguredCurrencies")
        return self.limits.get(currency,{})

    def _key(self, ident):
        return self.prefix+"reservation:"+ident

    async def _index(self, currency, ident=None):
        key = self.prefix+"live:"+currency
        for _ in range(12):
            prior = await self.store.get(key)
            if prior is None:
                # Only a missing index needs a scan. Preserve earlier, still active holds.
                prefix = self._key("")
                ids = [x[len(prefix):] for x in await self.store.list(prefix) if not x.endswith(":lock")]
                if ident is not None and ident not in ids:
                    ids.append(ident)
                if await self.store.add(key, ids):
                    return ids
            elif ident is None or ident in prior:
                return prior
            elif await self.store.compare_and_set(key, prior, [*prior,ident]):
                return [*prior,ident]
        raise BudgetExceededError("Could not record reservation in the live index")

    async def _live(self,currency):
        span = self._limit(currency).get("windowSeconds",86400)*1000
        start = self.now()//span*span
        ids = await self._index(currency)
        live = []
        for ident in ids:
            item = await self.store.get(self._key(ident))
            if not item or item["state"]=="released" or item["amount"]["format"]["code"]!=currency:
                continue
            if item["state"]=="settled" and item.get("settledAt") and item["settledAt"] < stamp(start):
                continue
            live.append(item)
        if len(live)!=len(ids):
            await self.store.compare_and_set(self.prefix+"live:"+currency,ids,[x["id"] for x in live])
        return live

    async def reserve(self, id: str, principal_id: str, operation_id: str, amount: Money, *, ttl_seconds=900) -> dict:
        m = assert_money(amount)
        code, scale = m["format"]["code"], m["format"]["decimals"]
        limit = self._limit(code)
        if limit and limit["decimals"] != scale:
            raise BudgetExceededError(f"Budget for {code} is configured with {limit['decimals']} decimals, amount has {scale}")
        if "perOperation" in limit and m["minor"] > limit["perOperation"]:
            raise BudgetExceededError(f"Amount {m['minor']} exceeds the per-operation cap {limit['perOperation']} {code}")
        if not id or not principal_id or not operation_id or ttl_seconds <= 0:
            raise ValueError("Invalid reservation")
        key = self._key(id)
        at = self.now()
        reservation = dict(id=id,principalId=principal_id,operationId=operation_id,amount=m,state="held",
                           createdAt=stamp(at),expiresAt=stamp(at+ttl_seconds*1000))

        def replay(old):
            if any(old[k]!=reservation[k] for k in ("amount","principalId","operationId")):
                raise BudgetExceededError(f"Reservation {id} already exists with different terms")
            return old

        if old := await self.store.get(key):
            return replay(old)
        lock = key+":lock"
        if await self.store.incr(lock,10)!=1:
            if old := await self.store.get(key):
                return replay(old)
            raise BudgetExceededError(f"Reservation {id} is being created by another worker")
        try:
            if old := await self.store.get(key):
                return replay(old)
            await self.store.set(key,reservation,ttl_seconds+60)
            try:
                await self._index(code,id)
                if "perWindow" in limit:
                    for attempt in range(3):
                        live = await self._live(code)
                        total = sum(r["amount"]["minor"] for r in live)
                        if total <= limit["perWindow"]:
                            break
                        if attempt==2 or max(live,key=lambda r:(r["createdAt"],r["id"]))["id"] != id:
                            raise BudgetExceededError(f"Window cap {limit['perWindow']} {code} would be exceeded ({total} held)")
                        await asyncio.sleep(0.01)
                return reservation
            except Exception:
                await self.release(id)
                raise
        finally:
            await self.store.delete(lock)

    async def window_total(self,currency: str) -> int:
        return sum(x["amount"]["minor"] for x in await self._live(currency))

    async def remaining(self,currency: str) -> Money | None:
        limit = self._limit(currency)
        if "perWindow" not in limit:
            return None
        return money(max(0,limit["perWindow"] - await self.window_total(currency)), money_format(currency,limit["decimals"]))

    async def reconcile(self, id: str, outcome: str) -> dict:
        if outcome not in ("released","settled"):
            raise ValueError("Unknown reservation outcome")
        key = self._key(id)
        for _ in range(5):
            old = await self.store.get(key)
            if not old or old["state"]!="held":
                raise ValueError("Reservation is missing or already closed")
            item = dict(old,state=outcome)
            ttl = None
            if outcome=="settled":
                now = self.now()
                item["settledAt"] = stamp(now)
                span = self._limit(old["amount"]["format"]["code"]).get("windowSeconds",86400)*1000
                ttl = math.ceil((span-now%span)/1000)+60
            if await self.store.compare_and_set(key,old,item,ttl):
                return item
        raise RuntimeError("Reservation changed concurrently")

    async def settle(self,id: str):
        return await self.reconcile(id,"settled")

    async def release(self,id: str):
        return await self.reconcile(id,"released")

    @staticmethod
    def total(amounts: Iterable[Money]) -> Money | None:
        result = None
        for amount in amounts:
            result = add_money(result,amount) if result else assert_money(amount,allow_zero=True)
        return result

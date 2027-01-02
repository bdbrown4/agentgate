"""Exact minor units, merchant terms, and atomic reservations for payments."""

from __future__ import annotations

import asyncio
import math
import random
import re
import time
from collections.abc import Callable, Iterable
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from datetime import UTC, datetime
from typing import Any, NotRequired, TypedDict
from uuid import uuid4

from .._protocol import _count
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
    if not _count(decimals) or decimals > 18:
        raise ValueError("Invalid currency precision")
    fmt: MoneyFormat = {"code": code, "decimals": int(decimals)}
    if network is not None:
        if not isinstance(network, str) or not re.fullmatch(
            r"[a-zA-Z0-9][a-zA-Z0-9:._-]*", network
        ):
            raise ValueError("Invalid currency network")
        fmt["network"] = network
    return fmt


def money(minor: int, fmt: MoneyFormat) -> Money:
    if not _count(minor) or not isinstance(fmt, dict):
        raise ValueError("Expected nonnegative, interoperable integer minor units")
    return {
        "minor": int(minor),
        "format": money_format(fmt.get("code"), fmt.get("decimals"), fmt.get("network")),
    }


def assert_money(value: Any, *, allow_zero=False, max_minor: int | None = None) -> Money:
    if not isinstance(value, dict):
        raise ValueError("Expected a Money object")
    if "minor" not in value or "format" not in value:
        raise ValueError("Expected nonnegative, interoperable integer minor units")
    result = money(value["minor"], value["format"])
    if not allow_zero and not result["minor"]:
        raise ValueError("Amount must be greater than zero")
    if max_minor is not None and result["minor"] > max_minor:
        raise ValueError("Amount exceeds the allowed maximum")
    return result


def add_money(a: Money, b: Money) -> Money:
    first, second = (assert_money(v, allow_zero=True) for v in [a, b])
    if first["format"] != second["format"]:
        raise ValueError("Currencies must match exactly")
    return money(first["minor"] + second["minor"], first["format"])


def parse_money(text: str, fmt: MoneyFormat) -> Money:
    match = re.fullmatch(r"([0-9]+)(?:\.([0-9]+))?", text.strip())
    if not match:
        raise ValueError("Malformed or negative amount")
    scale = money(0, fmt)["format"]["decimals"]
    frac = match.group(2) or ""
    if len(frac) > scale:
        raise ValueError("Excess decimal places")
    digits = (match.group(1) + frac.ljust(scale, "0")).lstrip("0")
    if len(digits) > 16:
        raise ValueError("Amount too large")
    return money(int(digits or "0"), fmt)


def format_money(value: Money) -> str:
    item = assert_money(value, allow_zero=True)
    fmt = item["format"]
    scale = fmt["decimals"]
    digits = str(item["minor"]).zfill(scale + 1)
    amount = digits[:-scale] + "." + digits[-scale:] if scale else digits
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
        raise PermissionError(
            f"Missing scope {payment_scope(action)} (a {action} grant does not follow from any other)"
        )


def terms_fingerprint(terms: dict) -> str:
    """Canonical SHA-256 digest shared with all AgentGate payment engines."""
    return hash_arguments(
        {
            "merchant": terms["merchant"],
            "action": terms["action"],
            "items": [
                {
                    "id": x["id"],
                    "quantity": x["quantity"],
                    "unit": money_to_json(assert_money(x["unit"])),
                }
                for x in terms["items"]
            ],
            "total": money_to_json(assert_money(terms["total"])),
            "currency": terms["currency"],
            "expiresAt": terms.get("expiresAt"),
            "method": terms.get("method"),
            "metadata": terms.get("metadata") or {},
        }
    )


def now_ms():
    return time.time_ns() // 1_000_000


def stamp(ms):
    return (
        datetime.fromtimestamp(ms / 1000, UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


class BudgetExceededError(ValueError):
    """The reservation conflicts with the host's limits or an existing hold."""


class _InactiveReservationError(ValueError):
    """Only the absence of an active hold is harmless during payment cleanup."""


class SpendBudget:
    """Coordinate holds across workers. Limits are shared across the store namespace."""

    def __init__(
        self,
        store: StateStore,
        limits: Iterable[dict],
        *,
        prefix="payments:budget:",
        now: Callable[[], int] = now_ms,
        allow_unconfigured_currencies=False,
    ):
        self.store, self.prefix, self.now = store, prefix, now
        self.limits: dict[str, dict] = {}
        if type(allow_unconfigured_currencies) is not bool:
            raise ValueError("allow_unconfigured_currencies must be a boolean")
        self.allow_other = allow_unconfigured_currencies
        for entry in limits:
            if not isinstance(entry, dict) or entry.keys() - {
                "currency",
                "decimals",
                "windowSeconds",
                "perWindow",
                "perOperation",
            }:
                raise ValueError("Unknown spend limit option")
            currency = entry["currency"]
            fmt = money_format(currency, entry["decimals"])
            seconds = entry.get("windowSeconds", 86400)
            if (
                currency in self.limits
                or type(seconds) is not int
                or not 1 <= seconds <= 9_000_000_000
            ):
                raise ValueError("Invalid or duplicate spend window")
            for cap in ("perOperation", "perWindow"):
                if cap in entry:
                    money(entry[cap], fmt)
            self.limits[currency] = dict(entry)

    def _limit(self, currency):
        if currency not in self.limits and self.limits and not self.allow_other:
            raise BudgetExceededError(
                f"No budget is configured for {currency}; add a limit or set allowUnconfiguredCurrencies"
            )
        return self.limits.get(currency, {})

    def _key(self, ident):
        return self.prefix + "reservation:" + ident

    async def _index(self, currency, ident=None):
        key = self.prefix + "live:" + currency
        deadline = time.monotonic() + 4
        tracked = "perWindow" in self._limit(currency)
        while time.monotonic() < deadline:
            prior = await self.store.get(key) if tracked else None
            if prior is None:
                # Only a missing index needs a scan. Preserve earlier, still active holds.
                prefix = self._key("")
                ids = [
                    x[len(prefix) :]
                    for x in await self.store.list(prefix)
                    if not x.endswith(":lock")
                ]
                if ident is not None and ident not in ids:
                    ids.append(ident)
                if not tracked or await self.store.add(key, ids):
                    return ids
            elif ident is None or ident in prior:
                return prior
            elif await self.store.compare_and_set(key, prior, [*prior, ident]):
                return [*prior, ident]
            await asyncio.sleep(random.uniform(0.001, 0.016))
        raise RuntimeError("Budget index busy, retry this operation")

    @asynccontextmanager
    async def _locked(self, ident):
        key = self._key(ident)
        lock = key + ":lock"
        token = {"owner": str(uuid4())}
        prior = await self.store.get(lock)
        try:
            if prior is None:
                won = await self.store.add(lock, token, 10)
            else:
                won = (
                    isinstance(prior, dict)
                    and prior.get("status") == "released"
                    and await self.store.compare_and_set(lock, prior, token, 10)
                )
        except Exception:
            if await self.store.get(lock) != token:
                raise
            won = True
        if not won and await self.store.get(lock) != token:
            raise RuntimeError("Reservation busy, retry this operation")

        async def check():
            if not await self.store.compare_and_set(lock, token, token, 10):
                raise RuntimeError("Reservation lease expired")

        try:
            yield key, check
        finally:
            with suppress(Exception):
                await self.store.compare_and_set(lock, token, {"status": "released"}, 10)

    async def _live(self, currency):
        span = self._limit(currency).get("windowSeconds", 86400) * 1000
        start = stamp(self.now() // span * span)
        ids = await self._index(currency)

        def active(item):
            return (
                item
                and item["state"] != "released"
                and item["amount"]["format"]["code"] == currency
                and not (
                    item["state"] == "settled"
                    and item.get("settledAt")
                    and item["settledAt"] < start
                )
            )

        live, stale = [], []
        batch = getattr(self.store, "get_many", None)
        for offset in range(0, len(ids), 256):
            part = ids[offset : offset + 256]
            keys = [self._key(ident) for ident in part]
            rows = (
                await batch(keys)
                if batch
                else await asyncio.gather(*(self.store.get(key) for key in keys))
            )
            for ident, item in zip(part, rows, strict=True):
                if active(item):
                    live.append(item)
                else:
                    stale.append(ident)
        if stale and "perWindow" in self._limit(currency):
            # Do not prune a revived reservation based on a stale read.
            with suppress(Exception):
                async with AsyncExitStack() as stack:
                    remove = set()
                    for ident in stale[:16]:
                        key, _ = await stack.enter_async_context(self._locked(ident))
                        if not active(await self.store.get(key)):
                            remove.add(ident)
                    if remove:
                        await self.store.compare_and_set(
                            self.prefix + "live:" + currency,
                            ids,
                            [i for i in ids if i not in remove],
                        )
        return live

    @staticmethod
    def _match(old, terms):
        if any(old[k] != terms[k] for k in ("id", "amount", "principalId", "operationId")):
            raise BudgetExceededError(
                f"Reservation {terms['id']} already exists with different terms"
            )

    async def record_settlement(self, id, principal_id, operation_id, amount):
        """Restore a confirmed charge after an expired or interrupted hold."""
        m = assert_money(amount)
        code = m["format"]["code"]
        limit = self._limit(code)
        terms = {"id": id, "principalId": principal_id, "operationId": operation_id, "amount": m}
        async with self._locked(id) as (key, check):
            old = await self.store.get(key)
            if old:
                self._match(old, terms)
            if not old or old["state"] != "settled":
                now = self.now()
                span = limit.get("windowSeconds", 86400) * 1000
                ttl = math.ceil((span - now % span) / 1000) + 60
                row = dict(
                    terms,
                    state="settled",
                    settledAt=stamp(now),
                    createdAt=(old or {}).get("createdAt", stamp(now)),
                    expiresAt=stamp(now + ttl * 1000),
                )
                wrote = (
                    await self.store.compare_and_set(key, old, row, ttl)
                    if old
                    else await self.store.add(key, row, ttl)
                )
                if not wrote:
                    raise RuntimeError("Reservation changed during settlement")
            if "perWindow" in limit:
                await self._index(code, id)
            await check()

    async def reserve(
        self, id: str, principal_id: str, operation_id: str, amount: Money, *, ttl_seconds=900
    ) -> dict:
        m = assert_money(amount)
        code, scale = m["format"]["code"], m["format"]["decimals"]
        limit = self._limit(code)
        if limit and limit["decimals"] != scale:
            raise BudgetExceededError(
                f"Budget for {code} is configured with {limit['decimals']} decimals, amount has {scale}"
            )
        if "perOperation" in limit and m["minor"] > limit["perOperation"]:
            cap = format_money(money(limit["perOperation"], m["format"]))
            raise BudgetExceededError(
                f"Amount {format_money(m)} exceeds the per-operation cap {cap}"
            )
        if not id or not principal_id or not operation_id or ttl_seconds <= 0:
            raise ValueError("Invalid reservation")
        terms = {"id": id, "principalId": principal_id, "operationId": operation_id, "amount": m}
        async with self._locked(id) as (key, check):
            old = await self.store.get(key)
            if old:
                self._match(old, terms)
                if old["state"] == "settled":
                    return old
            at = self.now()
            reservation = dict(
                terms,
                state="held",
                expiresAt=stamp(at + ttl_seconds * 1000),
                createdAt=old["createdAt"] if old and old["state"] == "held" else stamp(at),
            )
            if old and old["state"] == "held" and old["expiresAt"] > stamp(at):
                # Keep the original lifetime, but always finish the cap check.
                reservation, wrote = old, True
            else:
                wrote = (
                    await self.store.compare_and_set(key, old, reservation, ttl_seconds + 60)
                    if old
                    else await self.store.add(key, reservation, ttl_seconds + 60)
                )
            if not wrote:
                raise RuntimeError("Reservation changed, retry this operation")
            if "perWindow" in limit:
                # Even an existing hold can predate the index write or limit check.
                await self._index(code, id)
                for attempt in range(3):
                    live = await self._live(code)
                    if not any(x["id"] == id for x in live):
                        raise RuntimeError("Reservation missing from live index")
                    total = sum(r["amount"]["minor"] for r in live)
                    if total <= limit["perWindow"]:
                        break
                    if (
                        attempt == 2
                        or max(live, key=lambda r: (r["createdAt"], r["id"]))["id"] != id
                    ):
                        await check()
                        if not await self.store.compare_and_set(
                            key, reservation, dict(reservation, state="released"), 60
                        ):
                            raise RuntimeError("Reservation changed, retry this operation")
                        cap = format_money(money(limit["perWindow"], m["format"]))
                        raise BudgetExceededError(f"Window cap {cap} would be exceeded")
                    await asyncio.sleep(0.01)
            await check()
            return reservation

    async def window_total(self, currency: str) -> int:
        return sum(x["amount"]["minor"] for x in await self._live(currency))

    async def remaining(self, currency: str) -> Money | None:
        limit = self._limit(currency)
        if "perWindow" not in limit:
            return None
        return money(
            max(0, limit["perWindow"] - await self.window_total(currency)),
            money_format(currency, limit["decimals"]),
        )

    async def reconcile(self, id: str, outcome: str) -> dict:
        return await self._transition(id, outcome)

    async def _transition(self, id: str, outcome: str, expected: dict | None = None) -> dict:
        if outcome not in ("released", "settled"):
            raise ValueError("Unknown reservation outcome")
        key = self._key(id)
        for _ in range(5):
            old = await self.store.get(key)
            if not old or old["state"] != "held":
                raise _InactiveReservationError("Reservation is missing or already closed")
            if expected is not None:
                self._match(old, expected)
            item = dict(old, state=outcome)
            ttl = 60
            if outcome == "settled":
                now = self.now()
                item["settledAt"] = stamp(now)
                span = (
                    self._limit(old["amount"]["format"]["code"]).get("windowSeconds", 86400) * 1000
                )
                ttl = math.ceil((span - now % span) / 1000) + 60
            if await self.store.compare_and_set(key, old, item, ttl):
                return item
        raise RuntimeError("Reservation changed concurrently")

    async def settle(self, id: str):
        return await self.reconcile(id, "settled")

    async def release(self, id: str):
        return await self.reconcile(id, "released")

    @staticmethod
    def total(amounts: Iterable[Money]) -> Money | None:
        result = None
        for amount in amounts:
            result = add_money(result, amount) if result else assert_money(amount, allow_zero=True)
        return result

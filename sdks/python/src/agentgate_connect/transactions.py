"""Durable admission for one merchant purchase and effect across transports."""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from hashlib import sha256
from inspect import isawaitable
from typing import Any, Literal, TypedDict, TypeGuard, TypeVar

from .state import StateStore


@dataclass(frozen=True)
class TransactionIntent:
    merchant: str
    purchase_id: str
    effect: str
    subject: str
    terms_hash: str


class TransactionRecord(TypedDict):
    key: str
    binding: str
    route: str
    status: Literal["running", "unknown", "succeeded", "cancelled", "failed"]
    reference: str


@dataclass(frozen=True)
class TransactionContext:
    key: str
    route: str


@dataclass(frozen=True)
class TransactionResolution:
    status: Literal["succeeded", "cancelled", "failed", "unknown"]
    reference: str = ""


class TransactionError(Exception):
    """A stable error code. Only confirmed outcomes can close a claim."""

    def __init__(self, code: str):
        self.code = code
        super().__init__("Transaction " + code)


Authorization = Callable[[], bool | Awaitable[bool]]
Action = Callable[[TransactionContext], TransactionResolution | Awaitable[TransactionResolution]]
_PREFIX = "transactions:v1:"
_PENDING = ("running", "unknown")
_TERMINAL = ("succeeded", "failed", "cancelled")


def _opaque(value: Any) -> bool:
    return type(value) is str and bool(re.fullmatch(r"[!-~]{1,256}", value))


def _label(value: Any) -> bool:
    return type(value) is str and bool(re.fullmatch(r"[A-Za-z0-9._:/-]{1,64}", value))


def _hash(value: Any) -> bool:
    return type(value) is str and bool(re.fullmatch("[a-f0-9]{64}", value))


def _digest(*fields: str) -> str:
    return sha256("\n".join(fields).encode("ascii")).hexdigest()


def transaction_claim(intent: TransactionIntent, route: str) -> TransactionRecord:
    """Compute a proposed row. Host databases must authorize and insert it atomically if absent."""
    if not (
        isinstance(intent, TransactionIntent)
        and _opaque(intent.merchant)
        and _opaque(intent.purchase_id)
        and _opaque(intent.subject)
        and _label(intent.effect)
        and _hash(intent.terms_hash)
        and _label(route)
    ):
        raise TransactionError("invalid")
    key = "agt1_" + _digest(
        "agentgate/transaction/v1", intent.merchant, intent.purchase_id, intent.effect
    )
    binding = _digest("agentgate/binding/v1", key, intent.subject, intent.terms_hash)
    return TransactionRecord(key=key, binding=binding, route=route, status="running", reference="")


async def _permitted(check: Authorization) -> None:
    try:
        answer = check()
        allowed = await answer if isawaitable(answer) else answer
    except Exception:
        allowed = False
    if allowed is not True:
        raise TransactionError("forbidden")


_T = TypeVar("_T")


async def _stored(operation: Callable[[], Awaitable[_T]]) -> _T:
    """Keep synchronous adapter calls and awaited work inside the same error boundary."""
    try:
        return await operation()
    except Exception:
        error = TransactionError("store")
    # Never attach adapter diagnostics to the public exception chain.
    raise error


def _valid_reference(status: str, ref: object) -> bool:
    return _opaque(ref) if status == "succeeded" else type(ref) is str and ref == ""


def _valid_record(row: object, claim: TransactionRecord) -> TypeGuard[TransactionRecord]:
    return (
        type(row) is dict
        and row.keys() == claim.keys()
        and row["key"] == claim["key"]
        and _label(row["route"])
        and _hash(row["binding"])
        and row["status"] in _PENDING + _TERMINAL
        and _valid_reference(row["status"], row["reference"])
    )


async def _resolve(action: Action, row: TransactionRecord) -> TransactionRecord:
    try:
        answer = action(TransactionContext(row["key"], row["route"]))
        result = await answer if isawaitable(answer) else answer
        if (
            isinstance(result, TransactionResolution)
            and type(result.status) is str
            and result.status in _TERMINAL
            and _valid_reference(result.status, result.reference)
        ):
            return {**row, "status": result.status, "reference": result.reference}
    except Exception:
        pass  # No inference from a lost response. Cancellation also leaves a durable claim.
    return {**row, "status": "unknown"}


class TransactionJournal:
    """One conditional insert and monotonic updates. An interrupted worker never loses its claim."""

    def __init__(self, store: StateStore):
        if not all(callable(getattr(store, f, None)) for f in ("get", "add", "compare_and_set")):
            raise TransactionError("store")
        self._store = store

    async def _read(self, claim: TransactionRecord) -> TransactionRecord:
        row = await _stored(lambda: self._store.get(_PREFIX + claim["key"]))
        if row is None:
            raise TransactionError("missing")
        if not _valid_record(row, claim):
            raise TransactionError("store")
        if row["binding"] != claim["binding"]:
            raise TransactionError("conflict")
        return row.copy()

    async def _replace(self, expected: TransactionRecord, new: TransactionRecord) -> bool:
        key = _PREFIX + expected["key"]
        return await _stored(lambda: self._store.compare_and_set(key, expected, new))

    async def _finish(self, row: TransactionRecord, new: TransactionRecord) -> TransactionRecord:
        for _ in range(2):
            if row["route"] != new["route"]:
                raise TransactionError("inconsistent")
            if row["status"] not in _PENDING:
                if new["status"] not in _PENDING and row != new:
                    raise TransactionError("inconsistent")
                return row
            if new == row:
                return row
            won = await self._replace(row, new)
            if won is True:
                return new.copy()
            if won is not False:
                raise TransactionError("store")
            row = await self._read(row)
        if row == new:
            return row
        raise TransactionError("inconsistent")

    async def execute(
        self, intent: TransactionIntent, route: str, authorize: Authorization, dispatch: Action
    ) -> TransactionRecord:
        """Reauthorize every route, including replays. Dispatch only on confirmed insertion."""
        claim = transaction_claim(intent, route)
        if not callable(dispatch):
            raise TransactionError("invalid")
        await _permitted(authorize)
        won = await _stored(lambda: self._store.add(_PREFIX + claim["key"], claim))
        if won is False:
            return await self._read(claim)
        if won is not True:
            raise TransactionError("store")
        return await self._finish(claim, await _resolve(dispatch, claim))

    async def inspect(
        self, intent: TransactionIntent, authorize: Authorization
    ) -> TransactionRecord:
        claim = transaction_claim(intent, "inspect")
        await _permitted(authorize)
        return await self._read(claim)

    async def recover(
        self, intent: TransactionIntent, authorize: Authorization, lookup: Action
    ) -> TransactionRecord:
        """Read authoritative provider state. Never dispatch a payment from lookup."""
        if not callable(lookup):
            raise TransactionError("invalid")
        row = await self.inspect(intent, authorize)
        if row["status"] not in _PENDING:
            return row
        new = await _resolve(lookup, row)
        if new["status"] in _PENDING:
            return await self._read(row)
        return await self._finish(row, new)

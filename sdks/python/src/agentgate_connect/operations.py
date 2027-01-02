"""Single-winner operation journal with a portable AgentGate record format."""

from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Callable
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
from uuid import uuid4

from .baseline import _canonical
from .gateway import Principal
from .state import StateStore

FENCE = "agentgate:downgrade-fence"
_FENCE_ERROR = (
    "Reserved by a newer AgentGate: this operation exists in a form 2.0.1 cannot read. "
    "Do not run it again on 2.0.1."
)


def stable_stringify(value: Any) -> str:
    """JSON value with UTF-16 sorted keys and the reference number format."""
    return _canonical(value)


def hash_arguments(args: Any) -> str:
    # The baseline formatter intentionally follows ECMAScript. Never round
    # identifiers or amounts into the same approval/operation fingerprint.
    def check(value):
        if (
            type(value) is int
            and abs(value) > 9007199254740991
            and Decimal(stable_stringify(value)) != value
        ):
            raise ValueError("Argument would lose precision in the interoperable number format")
        if isinstance(value, dict):
            for item in value.values():
                check(item)
        elif isinstance(value, (list, tuple)):
            for item in value:
                check(item)

    check(args)
    return hashlib.sha256(stable_stringify(args).encode()).hexdigest()


class OperationConflictError(ValueError):
    """An existing operation has different inputs, tool or owner."""


class OperationTransitionError(ValueError):
    """The operation has moved on to another state."""


class OperationOwnershipError(PermissionError):
    """Only the owner or an operations administrator can change this record."""


def _block(row):
    state = row["status"]
    if state in ("pending", "running"):
        return "in-flight"
    if state == "reconciled":
        state = row.get("reconciledAs", "unknown")
    return (
        {"succeeded": "settled", "unknown": "unresolved"}.get(state, "failed")
        if isinstance(state, str)
        else "unresolved"
    )


async def migrate_operations(
    store: StateStore,
    to: str,
    *,
    apply: bool = False,
    prefix: str = "operations:",
    on_skip: Callable[[str], None] | None = None,
) -> dict:
    """Offline migration. Dry run by default. Stop every writer before applying."""
    if to not in ("op", "legacy"):
        raise ValueError("Expected op or legacy")
    source, target = (prefix, prefix + "op:") if to == "op" else (prefix + "op:", prefix)
    blocked: list[dict[str, str]] = []
    rows: list[tuple[str, dict]] = []
    skipped = 0
    read = getattr(store, "_migration_read", store.get)
    damaged = object()

    async def read_record(key):
        try:
            value = await read(key)
            if value is not None:
                if not isinstance(value, dict) or not isinstance(value.get("updatedAt", ""), str):
                    return damaged
                # Preflight the same serialization used by the state adapters.
                json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
            return value
        except (ValueError, RecursionError, OverflowError):
            return damaged

    # Preflight the whole source before writing. One payment record that
    # cannot be downgraded blocks every copy, even if it appears last.
    for key in await store.list(source):
        if to == "op" and key.startswith((prefix + "op:", prefix + "lock:")):
            continue
        ident, row = key[len(source) :], await read_record(key)
        if (
            not isinstance(row, dict)
            or row.get("id") != ident
            or not isinstance(row.get("status"), str)
        ):
            if to == "legacy" and ident.startswith("pay2:"):
                blocked.append(
                    {"key": key, "id": ident, "status": "unknown", "state": "unresolved"}
                )
            skipped += 1
            if on_skip:
                on_skip(key)
            continue
        if to == "legacy" and ident.startswith("pay2:"):
            blocked.append({"key": key, "id": ident, "status": row["status"], "state": _block(row)})
        rows.append((ident, row))
    if blocked:
        return {"to": to, "applied": False, "copied": 0, "skipped": 0, "blocked": blocked}

    copied = 0
    for ident, row in rows:
        existing = await read_record(target + ident)
        if existing is damaged:
            skipped += 1
            if on_skip:
                on_skip(target + ident)
            continue
        if existing is not None and (
            existing.get("tool") == FENCE
            or row.get("updatedAt", "") <= existing.get("updatedAt", "")
        ):
            skipped += 1
            continue
        if (
            to == "legacy"
            and ident.startswith("pay:")
            and row["status"] == "reconciled"
            and row.get("reconciledAs") == "failed"
        ):
            row = {**row, "status": "failed"}
            row.setdefault("error", "reconciled as failed at the provider")
        if apply:
            await store.set(target + ident, row)
        copied += 1
    return {"to": to, "applied": apply, "copied": copied, "skipped": skipped, "blocked": []}


class OperationJournal:
    """Journal of effects. Omit the caller only in trusted host code."""

    def __init__(
        self,
        store: StateStore,
        *,
        prefix: str = "operations:",
        admin_scope: str = "operations:admin",
        now: Callable[[], int] = lambda: time.time_ns() // 1_000_000,
    ):
        self.store, self.prefix, self.admin_scope, self.now = store, prefix, admin_scope, now

    def _key(self, ident):
        return self.prefix + "op:" + ident

    def _stamp(self):
        return (
            datetime.fromtimestamp(self.now() / 1000, UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )

    async def _read(self, ident):
        key = self._key(ident)
        current = await self.store.get(key)
        if current is not None:
            return current
        legacy = await self.store.get(self.prefix + ident)
        if (
            isinstance(legacy, dict)
            and legacy.get("id") == ident
            and isinstance(legacy.get("status"), str)
        ):
            if await self.store.add(key, legacy):
                return legacy
            return await self.store.get(key)
        return None

    def _may(self, row, caller):
        return (
            caller is None or row["principalId"] == caller.id or self.admin_scope in caller.scopes
        )

    async def fence_legacy_id(self, ident: str) -> None:
        now = self._stamp()
        await self.store.add(
            self.prefix + ident,
            {
                "id": FENCE,
                "tool": FENCE,
                "principalId": FENCE,
                "argsHash": FENCE,
                "status": "failed",
                "attempt": 0,
                "upstreamIdempotent": False,
                "createdAt": now,
                "updatedAt": now,
                "error": _FENCE_ERROR,
            },
        )

    async def get(self, ident: str, caller: Principal | None = None) -> dict | None:
        row = await self._read(ident)
        return row if row and self._may(row, caller) else None

    async def status(self, ident: str, caller: Principal | None = None) -> str | None:
        row = await self.get(ident, caller)
        return row["status"] if row else None

    async def begin(
        self,
        tool: str,
        args: Any,
        principal: Principal,
        *,
        id: str | None = None,
        upstream_idempotent: bool = False,
    ) -> dict:
        ident = id if id is not None else str(uuid4())
        fingerprint = hash_arguments(args)
        for _ in range(5):
            row = await self._read(ident)
            if row is not None:
                if (row["tool"], row["argsHash"], row["principalId"]) != (
                    tool,
                    fingerprint,
                    principal.id,
                ):
                    raise OperationConflictError(ident)
                return {"record": row, "created": False}
            now = self._stamp()
            row = {
                "id": ident,
                "tool": tool,
                "argsHash": fingerprint,
                "principalId": principal.id,
                "status": "pending",
                "attempt": 1,
                "upstreamIdempotent": upstream_idempotent,
                "createdAt": now,
                "updatedAt": now,
            }
            if await self.store.add(self._key(ident), row):
                return {"record": row, "created": True}
        raise OperationConflictError(ident)

    async def _change(self, ident, allowed, target, caller=None, *, increment=False, **patch):
        for _ in range(5):
            row = await self._read(ident)
            if not row:
                raise KeyError(ident)
            if not self._may(row, caller):
                raise OperationOwnershipError(ident)
            interrupted = (
                target == "unknown"
                and row["status"] == "cancelled"
                and row.get("cancelledFrom") == "running"
            )
            if row["status"] not in allowed and not interrupted:
                raise OperationTransitionError(
                    f"Operation {ident} cannot go from {row['status']} to {target}"
                )
            next_row = {**row, **patch, "status": target, "updatedAt": self._stamp()}
            next_row.pop("claimToken", None)
            next_row.pop("cancelledFrom", None)
            if target == "running":
                next_row["claimToken"] = str(uuid4())
            if target == "cancelled" and row["status"] == "running":
                next_row["cancelledFrom"] = "running"
            if target == "succeeded" and row["status"] == "cancelled":
                next_row["lateOutcome"] = True
            if increment:
                next_row["attempt"] += 1
            try:
                if await self.store.compare_and_set(self._key(ident), row, next_row):
                    return next_row
            except Exception:
                if (
                    target == "running"
                    and (await self._read(ident) or {}).get("claimToken") == next_row["claimToken"]
                ):
                    return next_row
                raise
            if (
                target == "running"
                and (await self._read(ident) or {}).get("claimToken") == next_row["claimToken"]
            ):
                return next_row
        raise OperationTransitionError("Operation kept changing")

    async def start(self, ident: str) -> dict:
        return await self._change(ident, {"pending"}, "running")

    async def _interrupt_payment(self, claim: dict, dispatched: bool) -> bool:
        """Only the winner may return an undispatched claim to pending."""
        interrupted = (
            dispatched
            and claim["status"] == "cancelled"
            and claim.get("cancelledFrom") == "running"
        )
        if claim["status"] != "running" and not interrupted:
            return False
        row = dict(claim, status="unknown" if dispatched else "pending", updatedAt=self._stamp())
        row.pop("claimToken", None)
        row.pop("cancelledFrom", None)
        if dispatched:
            row["error"] = "Interrupted while recording the provider outcome"
        return await self.store.compare_and_set(self._key(claim["id"]), claim, row)

    async def succeed(self, ident: str, result_ref: str | None = None) -> dict:
        return await self._change(
            ident,
            {"pending", "running", "cancelled"},
            "succeeded",
            **({"resultRef": result_ref} if result_ref else {}),
        )

    async def fail(self, ident: str, error: str) -> dict:
        return await self._change(ident, {"pending", "running"}, "failed", error=error)

    async def mark_unknown(self, ident: str, detail: str | None = None) -> dict:
        return await self._change(
            ident, {"pending", "running"}, "unknown", **({"error": detail} if detail else {})
        )

    async def cancel(self, ident: str, caller: Principal | None = None) -> dict:
        return await self._change(ident, {"pending", "running"}, "cancelled", caller)

    async def reconcile(
        self, ident: str, status: str, *, result_ref: str | None = None, note: str | None = None
    ) -> dict:
        if status not in ("succeeded", "failed"):
            raise ValueError("Invalid reconciliation outcome")
        extra = {k: v for k, v in (("resultRef", result_ref), ("error", note)) if v}
        return await self._change(ident, {"unknown"}, "reconciled", reconciledAs=status, **extra)

    async def retry(
        self, ident: str, *, caller: Principal | None = None, force: bool = False
    ) -> dict:
        row = await self._read(ident)
        if not row:
            raise KeyError(ident)
        if not self._may(row, caller):
            raise OperationOwnershipError(ident)
        status, reason = row["status"], None
        if status in ("pending", "running"):
            reason = "already in flight"
        elif status == "succeeded":
            reason = "already succeeded"
        elif status == "unknown" and not row["upstreamIdempotent"] and not force:
            reason = "outcome unknown; reconcile before retrying (or force if you accept the risk)"
        elif status == "cancelled" and not force:
            reason = "cancelled; use force to restart it"
        elif status == "reconciled" and row.get("reconciledAs") == "succeeded":
            reason = "reconciled as succeeded"
        if reason:
            return {"allowed": False, "reason": reason, "record": row}
        restart = status in ("unknown", "cancelled")
        changed = await self._change(
            ident,
            {status},
            "pending",
            caller,
            increment=True,
            **({"restartedFrom": status} if restart else {}),
        )
        reason = f"attempt {changed['attempt']}"
        if restart:
            reason += f"; restarted after {status} - the earlier attempt may already have taken effect upstream"
        return {"allowed": True, "reason": reason, "record": changed}

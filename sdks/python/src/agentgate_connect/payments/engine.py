"""Merchant-owned dispatch. No request can select an unconfigured provider."""

from __future__ import annotations

import asyncio
import os
from collections.abc import Callable, Iterable, Mapping
from contextlib import suppress
from copy import deepcopy
from typing import NotRequired, Protocol, TypedDict
from urllib.parse import quote
from uuid import uuid4

from ..approval import ApprovalGate
from ..gateway import Principal, invoke
from ..operations import (
    OperationConflictError,
    OperationJournal,
    OperationTransitionError,
    hash_arguments,
)
from ..policy import PolicyDecision, ToolPolicy
from ..state import StateStore
from .money import (
    BudgetExceededError,
    Money,
    SpendBudget,
    _InactiveReservationError,
    assert_money,
    money_to_json,
    now_ms,
    stamp,
    terms_fingerprint,
)


class PaymentMethod(Protocol):
    """A handler reference identifies the provider. Keep all credentials out of the engine."""

    handler_id: str
    idempotent: bool

    def capabilities(self) -> dict: ...
    async def dispatch(self, request: dict) -> dict: ...
    async def status(self, request: dict) -> dict: ...


class ReceiptStore(Protocol):
    async def get(self, operation_id: str) -> dict | None: ...
    async def save(self, receipt: dict) -> None: ...


class SandboxMethod:
    """Process-local test double with explicit failure modes and a ledger of simulated captures."""

    idempotent = True

    def __init__(
        self,
        behaviors: Iterable[str] = (),
        *,
        handler_id="sandbox-handler",
        allow_in_production=False,
    ):
        self.handler_id = handler_id
        self.allow_in_production = allow_in_production
        self.behaviors = list(behaviors)
        self.ledger: dict[str, dict] = {}
        self.dispatches: list[dict] = []

    def capabilities(self):
        return {
            "name": "sandbox",
            "versions": ["1"],
            "operations": ["dispatch", "status"],
            "simulated": True,
        }

    @property
    def captures(self):
        return sum(r["state"] == "captured" for r in self.ledger.values())

    def _blocked(self):
        return not self.allow_in_production and (
            os.getenv("NODE_ENV") == "production" or os.getenv("AGENTGATE_ALLOW_SANDBOX") != "1"
        )

    async def dispatch(self, request: dict):
        if self._blocked():
            return {
                "ok": False,
                "definitive": True,
                "reason": "SandboxMethod is simulated and requires explicit opt-in",
            }
        key = request["idempotencyKey"]
        self.dispatches.append({"idempotencyKey": key, "amount": deepcopy(request["amount"])})
        if old := self.ledger.get(key):
            if old["state"] == "failed":
                return {"ok": False, "definitive": True, "reason": "previously failed"}
            return {
                "ok": True,
                "status": old["state"],
                "providerReference": old["providerReference"],
            }
        behavior = self.behaviors.pop(0) if self.behaviors else "capture"
        if behavior == "fail-before":
            return {
                "ok": False,
                "definitive": True,
                "reason": "sandbox: declined before processing",
            }
        if behavior == "fail-ambiguous":
            return {
                "ok": False,
                "definitive": False,
                "reason": "sandbox: connection lost, outcome unknown",
            }
        ref = f"sbx_{len(self.ledger) + 1}"
        self.ledger[key] = {
            "idempotencyKey": key,
            "amount": deepcopy(request["amount"]),
            "operationId": request["operationId"],
            "payee": request["payee"],
            "providerReference": ref,
            "state": "captured",
        }
        if behavior == "commit-then-drop":
            raise ConnectionError("sandbox: response dropped after commit")
        return {"ok": True, "providerReference": ref, "status": "captured"}

    async def status(self, request: dict):
        if self._blocked() or not (entry := self.ledger.get(request["idempotencyKey"])):
            return {"state": "unknown", "detail": "no record for that idempotency key"}
        return {"state": entry["state"], "amount": deepcopy(entry["amount"])}


def _uncertain(ident, note):
    return {"result": "needs-reconcile", "operationId": ident, "note": note}


def _declined(note):
    return {"result": "declined", "note": note}


def _unknown(note):
    return {"result": "still-unknown", "note": note}


def _failed(note):
    return {"result": "failed", "note": note, "definitive": True}


class _PaymentTerms(TypedDict):
    """Persisted before dispatch so a different worker can reconcile an uncertain outcome."""

    merchant: str
    total: Money
    fingerprint: str
    method: str
    providerKey: str
    idempotencyKey: str
    ap2: NotRequired[dict]
    providerReference: NotRequired[str]


class PaymentsEngine:
    """Bind a single provider dispatch to a principal, an immutable quote and a stable retry key."""

    def __init__(
        self,
        store: StateStore,
        methods: Iterable[PaymentMethod],
        *,
        journal: OperationJournal | None = None,
        receipts: ReceiptStore | None = None,
        policy: ToolPolicy | None = None,
        approvals: ApprovalGate | None = None,
        budget: SpendBudget | None = None,
        ap2=None,
        now: Callable[[], int] = now_ms,
    ):
        self.store = store
        self.methods = tuple(methods)
        self.journal = journal if journal is not None else OperationJournal(store)
        self.receipts, self.policy, self.approvals, self.budget, self.ap2, self.now = (
            receipts,
            policy,
            approvals,
            budget,
            ap2,
            now,
        )

    def method(self, name: str | None = None) -> PaymentMethod:
        if not self.methods:
            raise ValueError("No payment method is configured on this host")
        if not name:
            return self.methods[0]
        for method in self.methods:
            if method.capabilities()["name"] == name:
                return method
        names = ", ".join(m.capabilities()["name"] for m in self.methods)
        raise ValueError(f"Unsupported payment method '{name}' (configured: {names})")

    @property
    def requires_ap2(self):
        return self.ap2 is not None

    async def _operation(self, principal, key):
        tenant = self.ap2.merchant["id"] if self.ap2 else None
        scope = hash_arguments(["agentgate.payments.v2", principal.id, tenant])[:16]
        scoped = "pay2:" + scope + ":" + quote(key, safe="!'()*~")
        legacy = "pay:" + key
        old = await self.journal.get(legacy)
        if old and old["principalId"] == principal.id:
            return legacy, key, bool(await self.journal.get(scoped))
        return scoped, scoped, False

    async def attempt_state(self, principal, key, tool):
        """Distinguish a retryable payment from unresolved or committed work."""
        ident, _, ambiguous = await self._operation(principal, key)
        if ambiguous:
            return "in-progress"
        row = await self.journal.get(ident)
        if row is None:
            return "unpaid"
        if row["principalId"] != principal.id or row["tool"] != tool:
            return "in-progress"
        if (
            row["status"] == "failed"
            or (row["status"] == "reconciled" and row.get("reconciledAs") == "failed")
            or (row["status"] == "cancelled" and row.get("cancelledFrom") != "running")
        ):
            return "failed"
        return "unpaid" if row["status"] == "pending" else "in-progress"

    @staticmethod
    def _terms(ident):
        return "payments:engine:terms:" + ident

    async def _expire_settled_terms(self, ident: str, terms: Mapping[str, object]) -> None:
        # After durable success, failed cleanup can only retain evidence longer.
        with suppress(Exception):
            await self.store.compare_and_set(self._terms(ident), terms, terms, 86_400)

    @staticmethod
    def _outcome(ident):
        return "payments:engine:outcome:" + ident

    async def _save(self, receipt, key, method):
        await self.store.set(
            self._outcome(receipt["operationId"]),
            {"receipt": receipt, "providerKey": key, "method": method},
        )

    async def receipt(self, operation_id: str):
        """Private lookup for trusted hosts. Check ownership before returning any fields."""
        # The provider outcome wins unless the merchant has already recorded
        # a reversal. A stale capture in either store cannot permit fulfillment.
        recorded = (await self.store.get(self._outcome(operation_id)) or {}).get("receipt")
        if recorded and recorded.get("status") not in ("authorized", "captured"):
            return recorded
        archived = await invoke(self.receipts.get, operation_id) if self.receipts else None
        if archived and archived.get("status") not in ("authorized", "captured"):
            return archived
        return recorded or archived

    async def _close(self, row, status):
        if self.budget:
            with suppress(_InactiveReservationError):
                await self.budget.reconcile(f"{row['id']}:{row['attempt']}", status)

    @staticmethod
    async def _record_evidence(write):
        """Repeat only the idempotent storage of a known outcome."""
        for delay in (0, 0.025, 0.1, 0.25):
            if delay:
                await asyncio.sleep(delay)
            try:
                return await write()
            except Exception:
                if delay == 0.25:
                    raise

    async def _release_interrupted_hold(self, claim: dict, amount: Money) -> None:
        budget = self.budget
        if not budget:
            return
        # The store may have committed before reserve() raised. Verify the
        # exact terms on every CAS attempt, including after a lost reply.
        ident = f"{claim['id']}:{claim['attempt']}"
        expected = {
            "id": ident,
            "principalId": claim["principalId"],
            "operationId": claim["id"],
            "amount": amount,
        }

        async def release():
            with suppress(_InactiveReservationError, BudgetExceededError):
                await budget._transition(ident, "released", expected)

        await self._record_evidence(release)

    async def _settle(self, row, amount):
        if not self.budget:
            return
        for delay in (0, 0.025, 0.1, 0.25, 0.5):
            if delay:
                await asyncio.sleep(delay)
            try:
                await self.budget.record_settlement(
                    f"{row['id']}:{row['attempt']}", row["principalId"], row["id"], amount
                )
                return
            except BudgetExceededError:
                raise
            except Exception:
                if delay == 0.5:
                    raise

    async def _persist(self, ident, target, write, outcome=None):
        """Retry journal writes only. Never re-enter a payment provider here."""
        for delay in (0, 0.02, 0.08, 0.2, 0.5, 1):
            if delay:
                await asyncio.sleep(delay)
            try:
                await write()
                return
            except Exception as exc:
                with suppress(Exception):
                    saved = await self.journal.get(ident)
                    if (
                        saved
                        and saved["status"] == target
                        and (not outcome or outcome == saved.get("reconciledAs"))
                    ):
                        return
                if delay == 1 or isinstance(exc, OperationTransitionError):
                    raise

    @staticmethod
    def _matches_payment(status: object, total: dict) -> bool:
        """A mismatched status must neither close the hold nor overwrite a receipt."""
        if not isinstance(status, dict) or status.get("state") not in (
            "failed",
            "refunded",
            "authorized",
            "captured",
        ):
            return False
        if "amount" not in status:
            return True
        try:
            amount = assert_money(
                status["amount"], allow_zero=status["state"] == "failed", max_minor=total["minor"]
            )
        except (TypeError, ValueError):
            return False
        return amount["format"] == total["format"]

    async def _recover(self, record, basis):
        ident = record["id"]
        stored = await self.store.get(self._terms(ident)) or {}
        prior = await self.store.get(self._outcome(ident)) or {}
        key = prior.get("providerKey") or stored.get("providerKey") or ident.removeprefix("pay:")
        method = prior.get("method") or stored.get("method") or basis.get("method")
        ref = (
            stored.get("providerReference")
            or prior.get("receipt", {}).get("providerReference")
            or record.get("resultRef")
        )
        resp = await invoke(
            self.method(method).status, {"idempotencyKey": key, "providerReference": ref}
        )
        if not self._matches_payment(resp, stored.get("total", basis["total"])):
            return None
        receipt = self._evidence(
            record,
            resp,
            stored.get("merchant", basis["payee"]),
            stored.get("total", basis["total"]),
            ref,
        )
        await self._save(receipt, key, method)
        return receipt

    def _evidence(self, row, response, merchant, total, ref):
        receipt = {
            "operationId": row["id"],
            "principalId": row["principalId"],
            "status": response["state"],
            "payee": merchant,
            "total": assert_money(
                total if response["state"] == "failed" else response.get("amount", total)
            ),
            "at": stamp(self.now()),
            "nextAction": "Reconciled from provider evidence.",
            "supportReference": row["id"],
        }
        if ref:
            receipt["providerReference"] = ref
        return receipt

    async def _replay(self, row, merchant, total, method):
        ident, state = row["id"], row["status"]
        if state == "pending":
            return None
        if state == "running":
            return _uncertain(ident, "Another worker is processing this payment")
        if state == "unknown":
            return _uncertain(
                ident,
                "A previous attempt has an unknown outcome; reconcile against the provider before paying again",
            )
        if state == "cancelled":
            if row.get("cancelledFrom") == "running":
                return _uncertain(
                    ident,
                    "This payment was cancelled in flight. Check the provider before paying again.",
                )
            return _declined("This payment was cancelled")
        if state == "failed" or (state == "reconciled" and row.get("reconciledAs") == "failed"):
            reason = (
                "This payment already failed definitively"
                if state == "failed"
                else "This payment failed definitively at the provider (reconciled)"
            )
            if row.get("error"):
                reason += ": " + row["error"]
            return _failed(reason + ". Start a new operation with a new idempotency key.")
        if state != "succeeded" and row.get("reconciledAs") != "succeeded":
            return _uncertain(
                ident,
                "This payment was reconciled without a definite outcome; check the provider before paying again",
            )
        receipt = await self.receipt(ident)
        if not receipt:
            with suppress(Exception):
                receipt = await self._recover(
                    row, {"payee": merchant, "total": total, "method": method}
                )
        if not receipt or receipt.get("status") not in (
            "authorized",
            "captured",
            "refunded",
            "failed",
        ):
            return _uncertain(
                ident,
                "This payment completed, but its receipt is unavailable and the provider could not confirm the outcome; reconcile against the provider before paying again",
            )
        if receipt["status"] == "failed":
            return _failed(
                "The provider reports that this payment failed after it was accepted. Start a new operation with a new idempotency key."
            )
        return {"result": "already-paid", "receipt": receipt}

    @staticmethod
    def _consent_keys(evidence):
        if not evidence:
            return ()
        digests = sorted(set(evidence.get("openClaimHashes", [])))
        return (
            "payments:ap2:consent:" + evidence["checkoutHash"],
            *("payments:ap2:open:" + digest for digest in digests),
        )

    async def _claim_consents(self, claim, evidence):
        """The closed checkout and every open grant are single use, even
        across alternate disclosures of the same signed authorization."""
        for key in self._consent_keys(evidence):
            marker = {"operationId": claim["id"], "attempt": claim["attempt"], "at": self.now()}
            old = await self.store.get(key)
            if old is None:
                if not await self.store.add(key, marker):
                    return False
            elif old.get("status") == "released" or old.get("operationId") == claim["id"]:
                # An untagged legacy release has a one-minute TTL. A CAS
                # would inherit that deadline and make the new grant reusable.
                if old.get("status") == "released" and not (
                    isinstance(old.get("owner"), str) and old["owner"]
                ):
                    return False
                if not await self.store.compare_and_set(key, old, marker):
                    return False
            else:
                return False
        return True

    async def _release_consents(self, claim, evidence):
        """Release only on definitive failure, matching this attempt as well
        as the operation. Ambiguous provider outcomes keep all grants held."""
        for key in self._consent_keys(evidence):
            for delay in (0, 0.025, 0.1):
                if delay:
                    await asyncio.sleep(delay)
                try:
                    owner = await self.store.get(key)
                    if (
                        not owner
                        or owner.get("operationId") != claim["id"]
                        or owner.get("attempt") != claim["attempt"]
                    ):
                        break
                    released = {"status": "released", "owner": str(uuid4())}
                    if await self.store.compare_and_set(key, owner, released):
                        break
                except Exception:
                    # A persistent store failure must leave the grant bound.
                    continue

    def fingerprint(self, *, merchant, action, items, total, method=None, expires_at=None):
        return terms_fingerprint(
            {
                "merchant": merchant,
                "action": action,
                "items": items,
                "total": total,
                "currency": total["format"]["code"],
                "expiresAt": expires_at,
                "method": method,
            }
        )

    async def pay(
        self,
        principal: Principal,
        *,
        action: str,
        merchant: str,
        items: list[dict],
        total: Money,
        idempotency_key: str,
        tool: str,
        method: str | None = None,
        expires_at: str | None = None,
        description: str | None = None,
        mandates: dict | None = None,
    ) -> dict:
        """Trusted host operation. Enforce the action's scope and resolve prices in the host first."""
        if (
            not isinstance(idempotency_key, str)
            or not idempotency_key.strip()
            or len(idempotency_key) > 255
        ):
            raise ValueError("A payment needs a stable idempotency key")
        total = assert_money(total)
        fp = self.fingerprint(
            merchant=merchant,
            action=action,
            items=items,
            total=total,
            method=method,
            expires_at=expires_at,
        )
        ident, key, ambiguous = await self._operation(principal, idempotency_key)
        if ambiguous:
            return _uncertain(
                ident,
                "Both a 2.0.1 and a scoped record exist for this key and owner; reconcile against the provider before paying again",
            )
        args = {
            "action": action,
            "merchant": merchant,
            "total": money_to_json(total),
            "fingerprint": fp,
        }
        previous = await self.journal.get(ident)
        if previous:
            if (previous["principalId"], previous["tool"], previous["argsHash"]) != (
                principal.id,
                tool,
                hash_arguments(args),
            ):
                return _declined("This idempotency key was already used with different terms")
            if prior := await self._replay(previous, merchant, total, method):
                return prior
        policy = self.policy
        decision = policy.decide(tool, principal) if policy is not None else None
        if decision and decision.effect == "deny":
            return _declined(f"Policy {decision.reason}: no payment was attempted")
        if decision and decision.effect == "ask" and not self.approvals:
            return _declined(
                f"Policy {decision.reason}: a human approval is required but no approval channel is configured"
            )
        evidence = None
        if self.ap2:
            if not isinstance(mandates, dict) or not mandates:
                return _declined(
                    "AP2: fresh Checkout and Payment Mandates are required for this payment"
                )
            try:
                evidence = await self.ap2.verify_pair(mandates, total, items)
            except ValueError as exc:
                return _declined("AP2: " + str(exc))
        provider = self.method(method)
        provider_name = provider.capabilities()["name"]
        if ident != "pay:" + idempotency_key:
            await self.journal.fence_legacy_id("pay:" + idempotency_key)
        try:
            row = (
                await self.journal.begin(
                    tool,
                    args,
                    principal,
                    id=ident,
                    upstream_idempotent=getattr(provider, "idempotent", False) is True,
                )
            )["record"]
        except OperationConflictError:
            return _declined(
                f"Idempotency key '{idempotency_key}' was already used with different terms"
            )
        if prior := await self._replay(row, merchant, total, method):
            return prior
        blocked = await self._check_approval(ident, principal, tool, args)
        if blocked is not None:
            return blocked
        claim = await self._start_attempt(ident)
        if claim is None:
            return _uncertain(ident, "Another worker is processing this payment")

        terms = _PaymentTerms(
            merchant=merchant,
            total=total,
            fingerprint=fp,
            method=provider_name,
            providerKey=key,
            idempotencyKey=idempotency_key,
        )
        if evidence:
            terms["ap2"] = evidence
        refused = await self._reserve_attempt(claim, terms, principal, tool, policy, decision)
        if refused is not None:
            return refused
        return await self._dispatch(claim, terms, provider, description)

    async def _check_approval(
        self, ident: str, principal: Principal, tool: str, args: dict
    ) -> dict | None:
        if not self.approvals:
            return None
        approval = await self.approvals.check(principal, tool, args, independent=True)
        if approval["kind"] == "pending":
            return {
                "result": "needs-approval",
                "approvalId": approval["id"],
                "approvalUrl": approval["url"],
                "fingerprint": args["fingerprint"],
            }
        if approval["kind"] != "approved":
            await self._persist(
                ident, "failed", lambda: self.journal.fail(ident, "approval denied")
            )
            return _declined("The payment was denied")
        return None

    async def _start_attempt(self, ident: str) -> dict | None:
        claiming = asyncio.create_task(self.journal.start(ident))
        try:
            return await asyncio.shield(claiming)
        except asyncio.CancelledError:
            # A store may commit the CAS while cancellation is in flight.
            with suppress(Exception):
                claim = await asyncio.shield(claiming)
                await asyncio.shield(self.journal._interrupt_payment(claim, False))
            raise
        except OperationTransitionError:
            return None

    async def _reserve_attempt(
        self,
        claim: dict,
        terms: _PaymentTerms,
        principal: Principal,
        tool: str,
        policy: ToolPolicy | None,
        decision: PolicyDecision | None,
    ) -> dict | None:
        """Before dispatch we can safely release holds and return the claim to pending."""
        ident = claim["id"]
        evidence = terms.get("ap2")
        requested = False
        try:
            await self.store.set(self._terms(ident), terms)
            if self.budget:
                requested = True
                await self.budget.reserve(
                    f"{ident}:{claim['attempt']}", principal.id, ident, terms["total"]
                )
            if not await self._claim_consents(claim, evidence):
                await self._release_consents(claim, evidence)
                await self._close(claim, "released")
                await self._persist(
                    ident, "failed", lambda: self.journal.fail(ident, "AP2 consent already used")
                )
                return _declined(
                    "AP2: this signed consent was already redeemed; present fresh mandates"
                )
            # Consent and budget writes may have overlapped cancellation.
            # A replacement claim owns its own cleanup, even for the same key.
            current = await self.journal.get(ident)
            if current != claim:
                if (
                    current
                    and current["status"] == "cancelled"
                    and current["attempt"] == claim["attempt"]
                ):
                    await self._release_consents(claim, evidence)
                    await self._close(claim, "released")
                return _uncertain(ident, "The operation changed before dispatch. Check its status.")
        except BudgetExceededError as exc:
            reason = "budget: " + str(exc)
            await self._persist(ident, "failed", lambda: self.journal.fail(ident, reason))
            return _declined("Spend limit reached: " + str(exc))
        except (Exception, asyncio.CancelledError):
            await asyncio.shield(self._release_consents(claim, evidence))
            if requested:
                with suppress(Exception):
                    await asyncio.shield(self._release_interrupted_hold(claim, terms["total"]))
            await asyncio.shield(self.journal._interrupt_payment(claim, False))
            raise

        # A different policy cannot consume the original decision. A host
        # reconfiguration while we awaited the store requires fresh review.
        policy_changed = self.policy is not policy
        if policy_changed or (
            policy is not None
            and (decision is None or not policy.consume(tool, principal, decision.rule))
        ):
            await self._release_consents(claim, evidence)
            await self._close(claim, "released")
            reason = (
                "the payment policy changed before dispatch"
                if policy_changed
                else "the permitted use was exhausted by a concurrent call"
            )
            await self._persist(
                ident, "failed", lambda: self.journal.fail(ident, "policy: " + reason)
            )
            return _declined("Policy: " + reason + "; nothing was dispatched")
        return None

    async def _dispatch(
        self, claim: dict, terms: _PaymentTerms, provider: PaymentMethod, description: str | None
    ) -> dict:
        """From this point on, ambiguous failures require provider lookup. Keep the hold."""
        ident = claim["id"]
        try:
            response = await invoke(
                provider.dispatch,
                {
                    "operationId": ident,
                    "idempotencyKey": terms["providerKey"],
                    "amount": deepcopy(terms["total"]),
                    "payee": terms["merchant"],
                    "handlerId": provider.handler_id,
                    "description": description,
                },
            )
        except asyncio.CancelledError:
            # The provider may already have committed. Keep the hold and
            # preserve cancellation while enabling status-only recovery.
            try:
                await asyncio.shield(self.journal._interrupt_payment(claim, True))
            finally:
                raise
        except Exception:
            await self._persist(
                ident, "unknown", lambda: self.journal.mark_unknown(ident, "dispatch threw")
            )
            return _uncertain(
                ident, "The payment result is unknown; it will be reconciled, not retried blindly"
            )
        if not isinstance(response, dict):
            await self.journal._interrupt_payment(claim, True)
            return _uncertain(ident, "Unverified provider response")
        if (
            response.get("ok") is not True
            or response.get("status") not in ("authorized", "captured")
            or not response.get("providerReference")
        ):
            reason = response.get("reason") or "Unverified dispatch"
            if response.get("ok") is False and response.get("definitive") is True:
                await self._persist(ident, "failed", lambda: self.journal.fail(ident, reason))
                await self._release_consents(claim, terms.get("ap2"))
                await self._close(claim, "released")
                return _failed(reason)
            await self._persist(ident, "unknown", lambda: self.journal.mark_unknown(ident, reason))
            return _uncertain(ident, "Unverified result: " + reason)
        return await self._complete_attempt(claim, terms, response)

    async def _complete_attempt(self, claim: dict, terms: _PaymentTerms, response: dict) -> dict:
        """Save evidence before reporting a successful authorization or capture."""
        ident = claim["id"]
        ref = response["providerReference"]
        terms["providerReference"] = ref
        receipt = {
            "operationId": ident,
            "principalId": claim["principalId"],
            "status": response["status"],
            "payee": terms["merchant"],
            "total": terms["total"],
            "at": stamp(self.now()),
            "supportReference": ident,
            "providerReference": ref,
            "nextAction": "Nothing further is needed."
            if response["status"] == "captured"
            else "The payment is authorized; capture completes it.",
        }
        try:
            await self._record_evidence(lambda: self.store.set(self._terms(ident), terms))
            await self._record_evidence(
                lambda: self._save(receipt, terms["providerKey"], terms["method"])
            )
            await self._settle(claim, terms["total"])
            await self._persist(ident, "succeeded", lambda: self.journal.succeed(ident, ref))
        except asyncio.CancelledError:
            try:
                await asyncio.shield(self.journal._interrupt_payment(claim, True))
            finally:
                raise
        except Exception:
            await self.journal._interrupt_payment(claim, True)
            return _uncertain(
                ident,
                "Payment evidence could not be saved. Check the provider before paying again.",
            )
        await self._expire_settled_terms(ident, terms)
        if self.receipts:
            await invoke(self.receipts.save, deepcopy(receipt))
        return {"result": "paid", "receipt": receipt}

    async def reconcile(self, operation_id: str):
        """Ask the selected provider for evidence without dispatching again."""
        ident = operation_id
        row = await self.journal.get(ident)
        if (
            row
            and (
                row["status"] == "running"
                or (row["status"] == "cancelled" and row.get("cancelledFrom") == "running")
            )
            and row["updatedAt"] <= stamp(self.now() - 900_000)
        ):
            await self.journal._interrupt_payment(row, True)
            row = await self.journal.get(ident)
        if not row:
            return _unknown("No operation with that id")
        terms = await self.store.get(self._terms(ident)) or {}
        if row["status"] == "succeeded" or (
            row["status"] == "reconciled" and row.get("reconciledAs") == "succeeded"
        ):
            basis = await self.receipt(ident) or {}
            merchant = terms.get("merchant") or basis.get("payee")
            total = terms.get("total") or basis.get("total")
            if not merchant or not total:
                return _unknown(
                    "Neither the terms nor a receipt are recorded for this operation; repeat the payment call with the same idempotency key and terms to recover its outcome from the provider"
                )
            try:
                receipt = await self._recover(row, {"payee": merchant, "total": total})
            except Exception:
                return _unknown("The provider could not be asked")
            if not receipt:
                return _unknown("The provider does not know yet; try again later")
        elif row["status"] == "unknown":
            if not terms:
                return _unknown(
                    f"Terms were not recorded; support must check the provider by idempotency key '{ident}'"
                )
            key = terms.get("providerKey") or ident.removeprefix("pay:")
            ref = terms.get("providerReference")
            status = await invoke(
                self.method(terms.get("method")).status,
                {"idempotencyKey": key, "providerReference": ref},
            )
            if not self._matches_payment(status, terms["total"]):
                return _unknown("The provider does not know yet; try again later")
            if status["state"] == "failed":
                await self._persist(
                    ident,
                    "reconciled",
                    lambda: self.journal.reconcile(ident, "failed", note=status.get("detail")),
                    "failed",
                )
                await self._release_consents(row, terms.get("ap2"))
                await self._close(row, "released")
                return {
                    "result": "failed",
                    "note": status.get("detail") or "The provider reports failure",
                }
            receipt = self._evidence(row, status, terms["merchant"], terms["total"], ref)
            await self._save(receipt, key, terms.get("method"))
            await self._settle(row, terms["total"])
            await self._persist(
                ident,
                "reconciled",
                lambda: self.journal.reconcile(ident, "succeeded", result_ref=ref),
                "succeeded",
            )
            await self._expire_settled_terms(ident, terms)
        else:
            return _unknown(f"Operation is {row['status']}, nothing to reconcile")
        if self.receipts:
            await invoke(self.receipts.save, deepcopy(receipt))
        if receipt["status"] == "failed":
            return {
                "result": "failed",
                "note": "The journal recorded success but the provider now reports failure; the recorded outcome was updated and needs review",
                "receipt": receipt,
            }
        return {
            "result": "succeeded",
            "note": "Provider reports " + receipt["status"],
            "receipt": receipt,
        }

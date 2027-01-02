"""Interrupted reservations, journal writes, confirmation and provider recovery."""
import asyncio

import pytest

from agentgate_connect import OperationJournal, Principal, ToolPolicy, payments
from agentgate_connect.state import MemoryStore

USER = Principal("alice", "Alice")
USD = payments.money_format("USD", 2)
UNIT = payments.money(250, USD)


def budget_for(store, now=None):
    return payments.SpendBudget(store, [dict(currency="USD", decimals=2, perWindow=300)],
                                **({"now": now} if now is not None else {}))


async def buy(engine, key="test", merchant="Bakery"):
    return await engine.pay(USER, tool="buy", merchant=merchant, action="checkout:pay",
                            items=[dict(id="loaf", quantity=1, unit=UNIT)], total=UNIT, idempotency_key=key)


@pytest.mark.parametrize("change", ["added", "removed", "replaced", "paused"])
def test_policy_must_still_authorize_dispatch_after_reserving_budget(change):
    async def run():
        reserved = asyncio.Event()
        resume = asyncio.Event()

        class WaitingBudget(payments.SpendBudget):
            async def reserve(self, *args, **kwargs):
                hold = await super().reserve(*args, **kwargs)
                reserved.set()
                await resume.wait()
                return hold

        store = MemoryStore()
        budget = WaitingBudget(store, [{"currency": "USD", "decimals": 2, "perWindow": 300}])
        provider = payments.SandboxMethod(allow_in_production=True)
        policy = ToolPolicy(default_effect="allow")
        engine = payments.PaymentsEngine(
            store, [provider], budget=budget, policy=None if change == "added" else policy
        )

        task = asyncio.create_task(buy(engine))
        await asyncio.wait_for(reserved.wait(), timeout=5)
        if change == "removed":
            engine.policy = None
        elif change == "paused":
            policy.pause()
        else:
            engine.policy = ToolPolicy(default_effect="deny")
        resume.set()

        assert (await task)["result"] == "declined"
        assert provider.dispatches == []
        assert await budget.window_total("USD") == 0

    asyncio.run(run())


def test_journal_cancellation_during_reservation_stops_dispatch_and_frees_hold():
    async def run():
        store = MemoryStore()
        journal = OperationJournal(store)

        class CancellingBudget(payments.SpendBudget):
            async def reserve(self, *args, **kwargs):
                hold = await super().reserve(*args, **kwargs)
                await journal.cancel(hold["operationId"], USER)
                return hold

        budget = CancellingBudget(store, [{"currency": "USD", "decimals": 2, "perWindow": 300}])
        provider = payments.SandboxMethod(allow_in_production=True)
        engine = payments.PaymentsEngine(store, [provider], budget=budget, journal=journal)
        result = await buy(engine)
        assert provider.dispatches == []
        assert result["result"] == "needs-reconcile"
        assert await journal.status(result["operationId"]) == "cancelled"
        assert await budget.window_total("USD") == 0

    asyncio.run(run())


def test_cleanup_keeps_store_failures_distinct_from_an_inactive_hold():
    class Store(MemoryStore):
        async def get(self, key):
            if provider.dispatches and key.startswith("payments:budget:reservation:"):
                raise ValueError("store could not decode the reservation")
            return await super().get(key)

    async def run():
        store = Store()
        budget = budget_for(store)
        with pytest.raises(ValueError, match="missing or already closed"):
            await budget.release("absent")
        engine = payments.PaymentsEngine(store, [provider], budget=budget)
        with pytest.raises(ValueError, match="store could not decode"):
            await buy(engine)
        assert len(provider.dispatches) == 1

    provider = payments.SandboxMethod(["fail-before"], allow_in_production=True)
    asyncio.run(run())


def test_interrupted_hold_rechecks_cap_and_released_hold_is_not_a_permit():
    async def run():
        class Store(MemoryStore):
            armed = False

            async def compare_and_set(self, key, old, new, ttl_seconds=None):
                if self.armed and key.endswith("live:USD"):
                    self.armed = False
                    raise RuntimeError("index unavailable")
                return await super().compare_and_set(key, old, new, ttl_seconds)

        store = Store()
        budget = budget_for(store)
        await budget.reserve("one", "alice", "one", UNIT)
        await budget.settle("one")
        store.armed = True
        with pytest.raises(RuntimeError, match="index unavailable"):
            await budget.reserve("two", "alice", "two", UNIT)
        for _ in range(2):
            with pytest.raises(payments.BudgetExceededError, match="3.00 USD"):
                await budget.reserve("two", "alice", "two", UNIT)
        assert await budget.window_total("USD") == 250

    asyncio.run(run())


def test_budget_index_lifecycle_and_batch_reads_under_contention():
    async def run():
        class Store(MemoryStore):
            reads = 0

            async def get_many(self, keys):
                self.reads += 1
                return await super().get_many(keys)

        store = Store()
        budget = payments.SpendBudget(store, [dict(currency="USD", decimals=2, perOperation=250)])
        await budget.reserve("one", "a", "one", UNIT)
        await budget.settle("one")
        assert not await store.list("payments:budget:live:")
        with pytest.raises(payments.BudgetExceededError, match="2.51 USD.*2.50 USD"):
            await budget.reserve("expensive", "a", "two", payments.money(251, USD))
        budget = payments.SpendBudget(store, [dict(currency="USD", decimals=2, perWindow=25000)])
        await asyncio.gather(*(budget.reserve(str(i), "a", str(i), UNIT) for i in range(70)))
        store.reads = 0
        assert await budget.window_total("USD") == 17750
        assert store.reads == 1

    asyncio.run(run())


def test_reconcile_after_expiry_is_idempotent_and_blocks_another_capture():
    async def run():
        clock = 1_000_000
        store = MemoryStore(now=lambda: clock)
        budget = budget_for(store, now=lambda: clock)
        provider = payments.SandboxMethod(["commit-then-drop"], allow_in_production=True)
        provider.idempotent = False
        engine = payments.PaymentsEngine(store, [provider], budget=budget)
        first = await buy(engine)
        ident = first["operationId"]
        assert first["result"] == "needs-reconcile"
        assert not (await engine.journal.retry(ident))["allowed"]
        clock += 1_000_000
        assert await budget.window_total("USD") == 0
        replies = await asyncio.gather(engine.reconcile(ident), engine.reconcile(ident))
        assert all(r["result"] == "succeeded" for r in replies)
        assert await budget.window_total("USD") == 250
        assert (await buy(engine))["result"] == "already-paid"
        assert (await buy(engine, merchant="Other"))["result"] == "declined"
        assert (await buy(engine, "second"))["result"] == "declined"
        assert provider.captures == 1

    asyncio.run(run())


@pytest.mark.parametrize("error", [True, False])
def test_lost_claim_response_and_transient_settlement(error):
    class Store(MemoryStore):
        phase = 0

        async def compare_and_set(self, key, old, new, ttl_seconds=None):
            if key.startswith("operations:op:") and new.get("status") == "succeeded" and self.phase == 1:
                self.phase = 2
                raise RuntimeError("transient write error")
            wrote = await super().compare_and_set(key, old, new, ttl_seconds)
            if wrote and key.startswith("operations:op:") and new.get("status") == "running" and self.phase == 0:
                self.phase = 1
                if error:
                    raise RuntimeError("lost reply")
                return False
            return wrote

    async def run():
        provider = payments.SandboxMethod(allow_in_production=True)
        store = Store()
        engine = payments.PaymentsEngine(store, [provider])
        with pytest.raises(ValueError, match="idempotency"):
            await buy(engine, "k" * 256)
        assert (await buy(engine, "k" * 255))["result"] == "paid"
        assert store.phase == 2 and provider.captures == 1

    asyncio.run(run())


def test_late_provider_result_after_cancel_is_reconcilable():
    async def run():
        class Provider(payments.SandboxMethod):
            async def dispatch(self, request):
                await engine.journal.cancel(request["operationId"])
                return await super().dispatch(request)

        provider = Provider(["commit-then-drop"], allow_in_production=True)
        engine = payments.PaymentsEngine(MemoryStore(), [provider])
        first = await buy(engine)
        assert (await engine.reconcile(first["operationId"]))["result"] == "succeeded"
        assert provider.captures == 1

    asyncio.run(run())

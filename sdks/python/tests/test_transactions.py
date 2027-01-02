import asyncio

import pytest

from agentgate_connect.state import MemoryStore
from agentgate_connect.transactions import TransactionIntent, TransactionJournal, TransactionError, TransactionResolution

INTENT = TransactionIntent("shop", "purchase", "capture", "owner", "a" * 64)
SUCCESS = TransactionResolution("succeeded", "receipt")


def test_cancellation_does_not_reopen_the_provider_call():
    async def scenario():
        store = MemoryStore()
        worker = TransactionJournal(store)
        entered = asyncio.Event()
        effects = []

        async def capture(context):
            effects.append(context)
            entered.set()
            await asyncio.Event().wait()

        task = asyncio.create_task(worker.execute(INTENT, "store", lambda: True, capture))
        await entered.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        restarted = TransactionJournal(store)
        pending = await restarted.execute(INTENT, "mcp", lambda: True, lambda _: pytest.fail("dispatched twice"))
        assert pending["status"] == "running"
        recovered = await restarted.recover(INTENT, lambda: True, lambda ctx: SUCCESS if effects == [ctx] else None)
        assert recovered["reference"] == "receipt" and recovered["route"] == "store"
        with pytest.raises(TransactionError, match="forbidden"):
            await restarted.inspect(INTENT, lambda: 1)

    asyncio.run(scenario())


def test_cancellation_during_claim_acknowledgement_stays_pending_on_retry():
    class Interrupted(MemoryStore):
        async def add(self, key, value, ttl_seconds=None):
            if await super().add(key, value, ttl_seconds):
                raise asyncio.CancelledError
            return False

    async def scenario():
        store = Interrupted()
        journal = TransactionJournal(store)

        def unexpected_dispatch(_):
            pytest.fail("an unconfirmed claim cannot dispatch")

        with pytest.raises(asyncio.CancelledError):
            await journal.execute(INTENT, "store", lambda: True, unexpected_dispatch)

        retry = await TransactionJournal(store).execute(
            INTENT, "mcp", lambda: True, unexpected_dispatch
        )
        assert (retry["route"], retry["status"]) == ("store", "running")

    asyncio.run(scenario())


def test_conflicting_evidence_does_not_overwrite_the_winning_receipt():
    async def scenario():
        journal = TransactionJournal(MemoryStore())

        async def capture(_):
            await journal.recover(INTENT, lambda: True, lambda _: SUCCESS)
            return TransactionResolution("failed")

        with pytest.raises(TransactionError, match="inconsistent"):
            await journal.execute(INTENT, "acp", lambda: True, capture)
        row = await journal.inspect(INTENT, lambda: True)
        assert (row["status"], row["reference"]) == ("succeeded", "receipt")

    asyncio.run(scenario())


def test_lost_write_acknowledgement_and_failed_auth_do_not_leak_details():
    class LostAck(MemoryStore):
        async def add(self, key, value, ttl_seconds=None):
            await super().add(key, value, ttl_seconds)
            raise OSError("private")

    async def scenario():
        journal = TransactionJournal(LostAck())
        for auth, code in [(lambda: 1 / 0, "forbidden"), (lambda: True, "store")]:
            with pytest.raises(TransactionError) as info:
                await journal.execute(INTENT, "mcp", auth, lambda _: pytest.fail("ambiguous admission"))
            assert info.value.__context__ is None
            assert str(info.value) == "Transaction " + code
        assert (await journal.inspect(INTENT, lambda: True))["status"] == "running"

    asyncio.run(scenario())

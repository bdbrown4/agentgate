"""Exercise cancellation at the boundary between host code and an ASGI client."""
import asyncio
import json

import pytest

from agentgate_connect import AgentGateway, Principal, payments
from agentgate_connect.state import MemoryStore


def test_cancellation_after_provider_commit_requires_status_only_recovery():
    async def run():
        committed = asyncio.Event()

        class DelayedPayment(payments.SandboxMethod):
            async def dispatch(self, request):
                outcome = await super().dispatch(request)
                committed.set()
                await asyncio.Event().wait()
                return outcome

        store = MemoryStore()
        provider = DelayedPayment(allow_in_production=True)
        engine = payments.PaymentsEngine(store, [provider])
        unit = payments.money(1000, payments.money_format("USD", 2))

        async def charge():
            return await engine.pay(
                Principal("alice", "Alice"), tool="buy", merchant="Bakery",
                action="checkout:pay", items=[dict(id="loaf", quantity=1, unit=unit)],
                total=unit, idempotency_key="one",
            )

        pending = asyncio.create_task(charge())
        await asyncio.wait_for(committed.wait(), 3)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        retry = await charge()
        assert retry["result"] == "needs-reconcile"
        recovered = await engine.reconcile(retry["operationId"])
        assert recovered["result"] == "succeeded" and recovered["receipt"]["status"] == "captured"
        assert (await charge())["result"] == "already-paid"
        assert provider.captures == len(provider.dispatches) == 1

    asyncio.run(asyncio.wait_for(run(), 6))


@pytest.mark.parametrize("at", ["parser", "handler", "normal"])
def test_asgi_disconnect_after_body(at):
    async def run():
        app = AgentGateway(name="Bakery", url="https://bakery.example", base_path="/v1")
        entered, finished, resume = asyncio.Event(), asyncio.Event(), asyncio.Event()
        responses, handlers = [], []
        queue = asyncio.Queue()

        async def pause():
            entered.set()
            try:
                await resume.wait()
            except asyncio.CancelledError:
                # Even a callback that suppresses cancellation must not let
                # the next stage start or publish a late response.
                finished.set()

        async def parse(args):
            if at == "parser":
                await pause()
            return args

        @app.tool("inspect", public=True, input_schema={"type": "object"}, parse_input=parse)
        async def inspect(args, ctx):
            handlers.append(ctx)
            if at == "handler":
                await pause()
            return {"content": [{"type": "text", "text": "Done"}]}

        async def send(msg):
            responses.append(msg)

        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                           "params": {"name": "inspect", "arguments": {}}}).encode()
        queue.put_nowait({"type": "http.request", "body": body[:9], "more_body": True})
        queue.put_nowait({"type": "http.request", "body": body[9:]})
        scope = {
            "type": "http", "method": "POST", "scheme": "https",
            "root_path": "/mounted", "path": "/mounted/v1/mcp",
            "query_string": b"", "headers": [(b"host", b"bakery.example"),
                                            (b"content-type", b"application/json"),
                                            (b"accept", b"application/json")],
        }
        request = asyncio.create_task(app(scope, queue.get, send))
        if at == "normal":
            await request
            assert len(handlers) == 1 and responses[0]["status"] == 200
            assert json.loads(responses[1]["body"])["result"]["content"][0]["text"] == "Done"
            return
        await asyncio.wait_for(entered.wait(), 3)
        queue.put_nowait({"type": "http.disconnect"})
        try:
            await asyncio.wait_for(finished.wait(), 2)
        finally:
            resume.set()
            await request
        assert not responses
        assert len(handlers) == int(at == "handler")
        assert all(ctx.canceled.is_set() for ctx in handlers)

    asyncio.run(asyncio.wait_for(run(), 7))

"""Local checks for independent ACP payment, order and request lifetimes."""
import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace

import httpx
import pytest

from agentgate_connect import AgentGateway, Principal, payments as p
from agentgate_connect.state import MemoryStore
from agentgate_connect.payments._acp_lease import CheckoutLease, LeaseLost


@asynccontextmanager
async def shop(*, behaviors=(), method=lambda _: "sandbox", currency="USD", scale=2):
    clock = SimpleNamespace(ms=1_700_000_000_000)
    store = MemoryStore(now=lambda: clock.ms)
    provider = p.SandboxMethod(behaviors)
    engine = p.PaymentsEngine(store, [provider])
    gateway = AgentGateway(name="Shop", url="https://shop.example", state=store,
                           verify=lambda *_: Principal("bob", "Bob", ("payments:pay",)), required=True)
    price = p.money(500, p.money_format(currency, scale))
    merchant = p.SandboxAcpMerchant({"cake": {"name": "Cake", "price": price}},
                                    currency=currency, token_secret="test-secret")
    p.mount_acp(gateway, engine=engine, merchant=merchant, store=store, method=method,
                session_ttl_seconds=60, now=lambda: clock.ms)
    p.mount_payments(gateway, engine=engine, merchant="Shop", price=p.catalog_price({"cake": price}))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=gateway),
                                 base_url="https://shop.example", headers={
                                     "api-version": "2026-04-17", "authorization": "Bearer test",
                                     "idempotency-key": "create"}) as client:
        async def create(**extra):
            result = await client.post("/checkout_sessions", json={
                "line_items": [{"id": "cake", "quantity": 1}], **extra})
            assert result.status_code == 201, result.text
            return "/checkout_sessions/" + result.json()["id"]

        async def pay(path, key="pay", **extra):
            token = merchant.issue_token("bob")
            return await client.post(path+"/complete", headers={"idempotency-key": key}, json={
                "payment_data": {"handler_id": "sandbox_token", "instrument": {
                    "type": "card", "credential": {"type": "token", "token": token}}}, **extra})
        yield SimpleNamespace(create=create, pay=pay, client=client, clock=clock, store=store,
                              merchant=merchant, engine=engine, provider=provider)
    await gateway.aclose()


@pytest.fixture(autouse=True)
def sandbox(monkeypatch):
    monkeypatch.setenv("AGENTGATE_ALLOW_SANDBOX", "1")


def test_checkout_retries_and_refunds():
    async def run(refunded):
        async with shop() as s:
            path = await s.create()
            order = s.merchant.create_order
            creates = 0

            async def fail_once(args):
                nonlocal creates
                creates += 1
                if creates == 1:
                    raise RuntimeError("internal order detail")
                return await order(args)
            s.merchant.create_order = fail_once
            first = await s.pay(path, buyer={"name": "Ada"})
            assert first.status_code == 500 and "internal order detail" not in first.text
            s.clock.ms += 720_000
            if refunded:
                original = s.engine.receipt

                async def refund(op):
                    return dict(await original(op), status="refunded")
                s.engine.receipt = refund
            assert (await s.pay(path, "changed", buyer={"name": "Other"})).status_code == 400
            retry = await s.pay(path, "retry")
            assert retry.status_code == (409 if refunded else 200), retry.text
            assert len(s.provider.dispatches) == 1 and creates == (1 if refunded else 2)
            if not refunded:
                assert retry.json()["buyer"] == {"name": "Ada"}
            else:
                assert retry.json()["code"] == "payment_refunded"
    asyncio.run(run(False))
    asyncio.run(run(True))


def test_expired_checkout_waits_for_positive_recovery_evidence():
    async def run():
        async with shop() as s:
            path = await s.create()
            # The worker stopped after locking the session but before starting a payment.
            key = "acp:session:" + path.rsplit("/", 1)[1]
            record = await s.store.get(key)
            record["session"]["status"] = "complete_in_progress"
            await s.store.set(key, record)
            s.clock.ms += 61_000

            async def unavailable(*args):
                raise OSError("internal journal detail")

            lookup = s.engine.attempt_state
            s.engine.attempt_state = unavailable
            response = await s.pay(path)
            assert not s.provider.dispatches
            assert response.status_code == 502 and response.json()["code"] == "payment_engine_error"
            assert "internal journal detail" not in response.text
            assert (await s.store.get(key))["session"]["status"] == "complete_in_progress"

            s.engine.attempt_state = lookup
            retry = await s.pay(path)
            assert retry.status_code == 409 and retry.json()["code"] == "session_expired"
            assert not s.provider.dispatches

    asyncio.run(run())


def test_checkout_lease_ownership_and_expiry():
    async def run():
        clock = SimpleNamespace(ms=100)
        store = MemoryStore(now=lambda: clock.ms)
        key = "acp:mutation:demo"
        first = await CheckoutLease.acquire(store, key, active=True)
        assert await CheckoutLease.acquire(store, key, active=True) is None
        clock.ms += 31_000
        second = await CheckoutLease.acquire(store, key, active=True)
        with pytest.raises(LeaseLost):
            await first.finish({"id": "old"}, 86400)
        await first.release()
        await second.check()
        await second.finish({"id": "new"}, 86400)
        await second.release()
        assert await store.get(key) == {"id": "new"}
    asyncio.run(run())


def test_checkout_mapping_pricing_and_terminal_failure():
    async def run():
        async with shop(behaviors=["fail-before"], currency="JPY", scale=0) as s:
            path = await s.create()
            assert (await s.pay(path)).status_code == 502
            assert (await s.pay(path, "second")).status_code == 200
            assert len(s.provider.dispatches) == 2 and s.provider.captures == 1
        async with shop(currency="KWD", scale=3) as s:
            s.merchant.fulfillment_options = lambda: [{"type": "shipping", "id": "express"}]

            def totals(lines, choices):
                fee = 300 if choices else 0
                return dict(currency="KWD", subtotal=500, shipping=fee, total=500+fee)
            s.merchant.totals = totals
            path = await s.create()
            assert (await s.client.post(path, json={"selected_fulfillment_options": ["bad"]})).status_code == 400
            changed = await s.client.post(path, json={"selected_fulfillment_options": [
                {"type": "shipping", "shipping": {"option_id": "express", "item_ids": ["cake"]}}]})
            assert changed.json()["totals"][-1]["amount"] == 800
            assert (await s.pay(path)).status_code == 200
        for method, code in [(None, 400), ("missing", 502)]:
            async with shop(method=lambda _: method) as s:
                path = await s.create()
                assert (await s.pay(path)).status_code == code
                assert (await s.client.post(path+"/cancel", json={})).status_code == 200
                assert not s.provider.dispatches
    asyncio.run(run())


def test_checkout_input_caps_and_payment_engine_errors():
    async def run():
        async with shop() as s:
            path = "/checkout_sessions"
            lines = [{"id": "cake", "quantity": 1}]
            assert (await s.client.post(path, json=dict(line_items=lines*501))).status_code == 400
            # The gateway's body cap runs before the per-checkout record cap.
            oversized = dict(line_items=lines, metadata={"key":"x"*1_048_576})
            assert (await s.client.post(path, json=oversized)).status_code == 413
            assert (await s.client.post(path, content=b'{"metadata":{"a":1e400}}')).status_code == 400
            assert not await s.store.list("acp:session:")

            async def interrupted(*args, **kwargs):
                raise ValueError("internal payment callback detail")
            s.engine.pay = interrupted
            assert (await s.client.post("/payments/pay", json={"item": "cake"})).status_code == 400
            response = await s.client.post("/payments/pay", json={"item": "cake", "idempotencyKey": "pay"})
            assert response.status_code == 500 and "callback detail" not in response.text
    asyncio.run(run())

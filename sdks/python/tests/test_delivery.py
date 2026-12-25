"""Only in-process ASGI calls, synthetic proofs and disposable storage."""
import asyncio
import base64
import hashlib
import json
import threading

import httpx
import pytest
from starlette.background import BackgroundTask
from starlette.responses import FileResponse, Response

from agentgate_connect import AgentGateway, payments
from agentgate_connect.state import MemoryStore, SQLiteStore

CREDENTIAL = "org.paymentauth/credential"
PRICE = payments.money(175, payments.money_format("USD", 2))
SITE = "https://shop.example"


def client(gateway):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=gateway), base_url=SITE)


async def rpc(c, name="report", credential=None):
    params = dict(name=name, arguments={})
    if credential:
        params["_meta"] = {CREDENTIAL: credential}
    reply = await c.post("/mcp", json=dict(jsonrpc="2.0", method="tools/call", id=5, params=params))
    return reply.json()


def token(method, challenge):
    parsed = payments.parse_challenge(challenge)
    return payments.encode_credential(dict(challenge=challenge, payload=method.issue(parsed["id"])))


def mpp(method, store=None, **options):
    return payments.Mpp(store or MemoryStore(), realm="local", challenge_key="test",
                        methods=[method], default_method="sandbox", **options)


@pytest.mark.parametrize("point", ["verify", "deliver", "timeout"])
def test_paid_mcp_survives_dropped_waiter(monkeypatch, point):
    monkeypatch.setenv("AGENTGATE_ALLOW_SANDBOX", "1")

    async def run():
        entered, resume = asyncio.Event(), asyncio.Event()
        history = []

        class Provider(payments.SandboxMppMethod):
            async def verify(self, challenge, payload):
                result = super().verify(challenge, payload)
                history.append("accepted")
                if point == "verify":
                    entered.set()
                    await resume.wait()
                return result

        async def deliver(args, info):
            history.append("delivery")
            if point != "verify":
                entered.set()
                await resume.wait()
            return {"data": {"value": 42}}

        audit = []
        g = AgentGateway(name="Shop", url=SITE, on_event=audit.append)
        method = Provider("test")
        payments.mount_mpp(g, mpp=mpp(method), path="/report", price=PRICE, deliver=deliver,
                           mcp_tool=payments.MppTool("report", {"type": "object"}, deliver,
                                                     timeout_ms=80 if point == "timeout" else 60000))
        async with client(g) as c:
            challenge = (await rpc(c))["error"]["data"]["challenge"]
            assert "1.75 USD" in challenge
            proof = token(method, challenge)
            pending = asyncio.create_task(rpc(c, credential=proof))
            await entered.wait()
            if point == "timeout":
                assert (await pending)["result"]["isError"]
            else:
                pending.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await pending
            attempt = (await rpc(c, credential=proof))["error"]["data"]
            assert "challenge" not in attempt and attempt["error"] == "in_progress"
            if point != "verify":
                assert attempt["receipt"]
            resume.set()
            await g.drain()
            if point != "timeout":
                assert sum(e.get("cancelled") is True and e["type"] == "tool_call" for e in audit) == 1
            paid = (await rpc(c, credential=proof))["result"]
            assert paid["data"] == {"value": 42} and paid["_meta"]["org.paymentauth/receipt"]
            assert (await rpc(c, credential=proof))["result"] == paid
            assert history == ["accepted", "delivery"]

    asyncio.run(asyncio.wait_for(run(), 5))


def test_binary_request_file_delivery_headers_and_background(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENTGATE_ALLOW_SANDBOX", "1")
    body = b"\xff\0\xfe\x80"
    file = tmp_path / "report.bin"
    file.write_bytes(body)
    ran = []

    async def deliver(req, info):
        out = FileResponse(file, background=BackgroundTask(ran.append, 1))
        out.headers.append("Link", "</a>")
        out.headers.append("Link", "</b>")
        out.headers.append("Set-Cookie", "private=never")
        return out

    async def run():
        g = AgentGateway(name="Shop", url=SITE)
        method = payments.SandboxMppMethod("test")
        payments.mount_mpp(g, mpp=mpp(method), path="/report", price=PRICE, deliver=deliver,
                           description="Téléchargement", method="POST")
        async with client(g) as c:
            r = await c.post("/report", content=body)
            assert r.status_code == 402 and r.json()["description"] == "Téléchargement"
            raw = r.headers["www-authenticate"]
            challenge = payments.parse_challenge(raw)
            terms = json.loads(base64.urlsafe_b64decode(challenge["request"] + "=="))
            assert terms["bodyHash"] == base64.urlsafe_b64encode(hashlib.sha256(body).digest()).decode().rstrip("=")
            auth = {"Authorization": "Payment " + token(method, raw)}
            assert (await c.post("/report", headers=auth, content=b"changed")).status_code == 402
            for _ in range(2):
                r = await c.post("/report", headers=auth, content=body)
                assert r.status_code == 200 and r.content == body
                assert "</a>" in r.headers["link"] and "</b>" in r.headers["link"]
                assert "set-cookie" not in r.headers
        assert ran == [1]

    asyncio.run(asyncio.wait_for(run(), 6))


def test_unavailable_verifier_and_partial_writes(monkeypatch):
    monkeypatch.setenv("AGENTGATE_ALLOW_SANDBOX", "1")

    async def run(phase):
        class Once(MemoryStore):
            failed = False
            def fault(self, key):
                if not self.failed and key.startswith("mpp:" + phase + ":"):
                    self.failed = True
                    raise OSError("unavailable")
            async def add(self, key, *args):
                self.fault(key)
                return await super().add(key, *args)
            async def set(self, key, *args):
                self.fault(key)
                return await super().set(key, *args)

        class Provider(payments.SandboxMppMethod):
            calls = 0
            def verify(self, challenge, payload):
                self.calls += 1
                if phase == "provider" and self.calls == 1:
                    raise TimeoutError()
                return super().verify(challenge, payload)

        store = Once()
        method = Provider("test")
        g = AgentGateway(name="Shop", url=SITE)
        payments.mount_mpp(g, mpp=mpp(method, store), path="/report", price=PRICE,
                           deliver=lambda *_: Response("saved"))
        async with client(g) as c:
            raw = (await c.get("/report")).headers["www-authenticate"]
            proof = {"authorization": "Payment " + token(method, raw)}
            r = await c.get("/report", headers=proof)
            if r.status_code == 402:
                assert r.json()["error"] == "in_progress" and "www-authenticate" not in r.headers
                r = await c.get("/report", headers=proof)
            assert r.text == "saved" and "payment-receipt" in r.headers
            assert method.calls == (2 if phase == "provider" else 1)

    for phase in ("used", "payload", "accepted", "outcome", "provider"):
        asyncio.run(asyncio.wait_for(run(phase), 5))


def test_paid_auth_default_and_sandbox_guard(monkeypatch):
    monkeypatch.delenv("AGENTGATE_ALLOW_SANDBOX", raising=False)
    with pytest.raises(ValueError):
        payments.SandboxMppMethod()
    monkeypatch.setenv("AGENTGATE_ALLOW_SANDBOX", "1")

    async def run():
        g = AgentGateway(name="Shop", url=SITE, verify=lambda *_: None)
        method = payments.SandboxMppMethod("test")
        payments.mount_mpp(g, mpp=mpp(method), path="/report", price=PRICE, deliver=None,
                           mcp_tool=payments.MppTool("report", {"type": "object"}, None))
        async with client(g) as c:
            assert (await c.get("/report")).status_code == 401
            assert (await rpc(c))["error"]["code"] == -32001
            preflight = await c.options("/report", headers={"Origin": SITE, "Access-Control-Request-Method": "GET"})
            assert "payment-authorization" in preflight.headers["access-control-allow-headers"]
            assert "payment-receipt" in preflight.headers["access-control-expose-headers"]

    asyncio.run(run())


def test_sync_work_is_bounded_without_starving_health_audit_or_sqlite():
    async def run():
        audit, held = [], threading.Event()
        g = AgentGateway(name="Shop", url=SITE, sync_workers=1, on_event=audit.append)
        started = asyncio.Event()
        loop = asyncio.get_running_loop()

        @g.tool("slow", public=True)
        def slow(args, ctx):
            loop.call_soon_threadsafe(started.set)
            held.wait(5)
            return {}

        @g.tool("ok", public=True)
        async def ok(args, ctx):
            ctx.progress(1, total=2, message="Halfway")
            return {"ready": True}

        @g.tool("exit", public=True)
        async def exits(args, ctx):
            raise SystemExit(2)

        async with client(g) as c:
            first = asyncio.create_task(rpc(c, "slow"))
            try:
                await started.wait()
                assert (await rpc(c, "slow"))["result"]["isError"]
                assert (await rpc(c, "exit"))["result"]["isError"]
                assert (await rpc(c, "ok"))["result"]["structuredContent"]["ready"]
                assert (await c.get("/health")).status_code == 200
                async with SQLiteStore() as store:
                    assert await store.add("key", "ok")
                    assert await store.get("key") == "ok"
                assert any(e.get("tool") == "ok" for e in audit)
            finally:
                held.set()
                await first

    asyncio.run(asyncio.wait_for(run(), 4))

@pytest.mark.parametrize("protocol", ["mcp", "http"])
def test_payment_finishes_and_audits_disconnect(protocol):
    async def run():
        entered, release, events = asyncio.Event(), asyncio.Event(), []
        app = AgentGateway(name="Shop", url=SITE, keys=[dict(key="test", scopes=["payments:pay"])],
                           on_event=events.append)

        class Provider(payments.SandboxMethod):
            async def dispatch(self, request):
                reply = await super().dispatch(request)
                entered.set()
                await release.wait()
                return reply

        provider = Provider(allow_in_production=True)
        store = MemoryStore()
        budget = payments.SpendBudget(store, [dict(currency="USD", decimals=2, perWindow=200)])
        engine = payments.PaymentsEngine(store, [provider], budget=budget)
        payments.mount_payments(app, engine=engine, merchant="Shop", price=payments.CatalogPrice({"tea": PRICE}))
        args = dict(item="tea", idempotencyKey="test")
        async with client(app) as c:
            c.headers["authorization"] = "Bearer test"
            path, body = ("/mcp", dict(jsonrpc="2.0", id=1, method="tools/call",
                                       params=dict(name="payments__pay", arguments=args))) if protocol == "mcp" else (
                                            "/payments/pay", args)
            task = asyncio.create_task(c.post(path, json=body))
            await asyncio.wait_for(entered.wait(), 3)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            release.set()
            await app.drain()
            assert any(e.get("type") == "request" and e.get("status") == 499 for e in events)
            if protocol == "mcp":
                assert any(e.get("type") == "tool_call" and not e.get("ok") for e in events)
            assert await budget.window_total("USD") == 175
            repeat = (await c.post(path, json=body)).json()
            if protocol == "mcp":
                assert "Already paid: 1.75 USD" in repeat["result"]["content"][0]["text"]
            else:
                assert repeat["result"] == "already-paid"
            assert provider.captures == 1

    asyncio.run(asyncio.wait_for(run(), 6))


def test_ucp_write_and_journal_survive_request_cancellation():
    from agentgate_connect._ucp_commerce import UcpCommerce, UcpRequest, run_commerce

    async def run():
        entered, release, saved = asyncio.Event(), asyncio.Event(), {}
        app = AgentGateway(name="Shop", url=SITE)

        async def write(ctx):
            entered.set()
            await release.wait()
            totals = [dict(type="total", amount=350)]
            return dict(id="basket", currency="USD", totals=totals, continue_url=SITE+"/review", line_items=[
                dict(id="line", quantity=2, item=dict(id="tea", title="Tea", price=175), totals=totals)])

        async def journal(key, start):
            saved[key["idempotencyKey"]] = await start()
            return saved[key["idempotencyKey"]]

        config = UcpCommerce(authorize=lambda _: "shopper", execute_once=journal)
        req = UcpRequest("create_cart", "profile", "mcp", "POST", SITE + "/mcp", {}, b"{}", {}, idempotency_key="one")
        op = dict(name="create_cart", capability="cart")
        work = asyncio.create_task(run_commerce(config, {"create_cart": write}, True, op, req, set(), app))
        await asyncio.wait_for(entered.wait(), 3)
        work.cancel()
        with pytest.raises(asyncio.CancelledError):
            await work
        release.set()
        await app.drain()
        assert saved["one"]["id"] == "basket"

    asyncio.run(asyncio.wait_for(run(), 6))


def test_gateway_auth_outage_and_encoded_paths():
    async def run():
        events = []

        def unavailable(*_):
            raise RuntimeError("internal provider data")

        app = AgentGateway(name="Shop", url=SITE, verify=unavailable, base_path="/api", on_event=events.append)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, root_path="/api"), base_url=SITE) as c:
            outage = await c.post("/api/mcp", headers={"Authorization": "Bearer test"}, json={})
            assert outage.status_code == 503 and outage.headers.get("retry-after")
            assert "www-authenticate" not in outage.headers and "internal" not in outage.text
            await c.get("/api/missing%23x%3F%0A")
            assert events[-1]["path"] == "/api/missing%23x%3F%0A"

    asyncio.run(run())


def test_raw_path_optional_and_bad_payment_inputs(monkeypatch):
    monkeypatch.setenv("AGENTGATE_ALLOW_SANDBOX", "1")
    async def run():
        app = AgentGateway(name="Shop", url=SITE, keys=[dict(key="test", scopes=["payments:read","payments:pay"])])
        method = payments.SandboxMppMethod("test")
        payments.mount_mpp(app, mpp=mpp(method), path="/report", price=PRICE, deliver=None)
        engine = payments.PaymentsEngine(MemoryStore(), [payments.SandboxMethod(allow_in_production=True)])
        payments.mount_payments(app, engine=engine, merchant="Shop", price=payments.CatalogPrice({"tea": PRICE}))

        async def adapter(scope, receive, send):
            await app({**scope, "raw_path": None}, receive, send)

        async with client(adapter) as c:
            c.headers["authorization"] = "Bearer test"
            assert (await c.get("/report")).status_code == 402
            for path in ("/payments/pay", "/payments/reconcile"):
                for data in (b'{"operationId":"\\ud800"}', b'['*1200 + b']'*1200, b'{"item":"\\ud800"}'):
                    assert (await c.post(path, content=data)).status_code == 400

    asyncio.run(run())

def test_identity_pool_is_reused_without_cookies_and_closed_at_shutdown():
    from agentgate_connect import IntrospectionAuthenticator

    async def run():
        calls = []

        def provider(request):
            assert "cookie" not in request.headers
            calls.append(request)
            return httpx.Response(200, json={"active": True, "username": "alice", "aud": SITE},
                                  headers={"set-cookie":"bad=one"})

        auth = IntrospectionAuthenticator(endpoint="https://id.example/check", audience=SITE,
                                         client_id="client", client_secret="test",
                                         transport=httpx.MockTransport(provider))
        app = AgentGateway(name="Shop", url=SITE, authenticators=[auth])
        first = await auth.verify("one")
        pool = auth._pool._client
        results = await asyncio.gather(*(auth.verify("next") for _ in range(6)))
        assert all(p.id == first.id for p in results)
        assert len(calls) == 7 and auth._pool._client is pool
        await app.aclose()
        assert pool.is_closed

    asyncio.run(run())

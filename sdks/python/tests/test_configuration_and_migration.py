"""Configuration, ownership and persistence checks with disposable local state."""
import asyncio
import json
import sqlite3
import threading

import httpx
import pytest

from agentgate_connect import AgentGateway, ApprovalGate, ConfigurationError, OAuthServer, Principal
from agentgate_connect import _migration_cli
from agentgate_connect.operations import migrate_operations
from agentgate_connect.payments.money import SpendBudget
from agentgate_connect.state import MemoryStore, PostgresStore, SQLiteStore

SITE = {"name": "Desk", "url": "https://fixture.example"}


def test_gateway_closes_a_shared_identity_provider_only_once():
    closed = []

    class IdentityProvider:
        async def __call__(self, request):
            return None

        async def aclose(self):
            closed.append(self)

    shared, other = IdentityProvider(), IdentityProvider()
    gateway = AgentGateway(**SITE, authenticators=[shared, other, shared])
    asyncio.run(gateway.aclose())

    assert closed == [shared, other]


def test_gateway_shutdown_survives_a_cancelled_waiter_and_repeat_calls():
    async def run():
        started = asyncio.Event()
        release = asyncio.Event()
        events = []

        class Provider:
            async def __call__(self, request):
                return None

            async def aclose(self):
                events.append("closing")
                started.set()
                await release.wait()
                events.append("closed")

        provider = Provider()
        gateway = AgentGateway(**SITE, authenticators=[provider, provider])
        first = asyncio.create_task(gateway.aclose())
        await asyncio.wait_for(started.wait(), 2)
        second = asyncio.create_task(gateway.aclose())
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert not second.done()
        release.set()
        await asyncio.wait_for(second, 2)
        await gateway.aclose()
        assert events == ["closing", "closed"]

    asyncio.run(run())


def test_gateway_releases_other_providers_and_workers_after_a_shutdown_error():
    async def run():
        closed = []

        class Provider:
            async def __call__(self, request):
                return None

            async def aclose(self):
                closed.append(self)
                if self is first:
                    raise RuntimeError("close failed")

        first, last = Provider(), Provider()
        gateway = AgentGateway(**SITE, authenticators=[first, last])
        assert await gateway._call(lambda: 42) == 42
        for _ in range(2):
            with pytest.raises(RuntimeError, match="close failed"):
                await gateway.aclose()
        assert closed == [first, last]
        for pool in (gateway._sync, gateway._audit):
            with pytest.raises(RuntimeError, match="shutdown"):
                await pool.call(lambda: None, ())

    asyncio.run(run())


def test_sqlite_store_shutdown_is_shared_across_waiters():
    async def run():
        store = SQLiteStore()
        await store.set("key", {"open": True})

        await asyncio.gather(store.close(), store.close())
        await store.close()
        with pytest.raises(RuntimeError, match="SQLite store is closed"):
            await store.get("key")

    asyncio.run(run())


def test_sqlite_shutdown_drains_accepted_writes_after_a_waiter_cancels(tmp_path):
    async def run():
        path = tmp_path / "state.sqlite"
        store = SQLiteStore(path)
        await store.set("key", "before")
        loop = asyncio.get_running_loop()
        writing = asyncio.Event()
        release = threading.Event()

        def hold_write(sql):
            if sql.startswith("INSERT"):
                loop.call_soon_threadsafe(writing.set)
                release.wait(5)

        store._db.set_trace_callback(hold_write)
        write = asyncio.create_task(store.set("key", "after"))
        try:
            await asyncio.wait_for(writing.wait(), 3)
            first = asyncio.create_task(store.close())
            await asyncio.sleep(0)
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
            with pytest.raises(RuntimeError, match="SQLite store is closed"):
                await store.get("key")
        finally:
            release.set()
            await write
            await store.close()

        async with SQLiteStore(path) as reopened:
            assert await reopened.get("key") == "after"

    asyncio.run(run())


def test_access_controls_reject_unknown_configuration_before_registration():
    for cfg in (
        {"keys": [{"key": "test", "scope": ["talk"]}]},
        {"keys": [{"name": "test", "secret": "a-private-value"}]},
        {"a2a": {"scope": ["talk"]}}, {"a2a": {"onMessage": lambda: None}},
        {"a2a": {"public": True, "scopes": ["talk"]}},
        {"require_explicit_policy": 0}, {"required": "false"},
    ):
        with pytest.raises(ConfigurationError) as caught:
            AgentGateway(**SITE, **cfg)
        assert "a-private-value" not in str(caught.value)

    app = AgentGateway(**SITE, keys=[{"key": "test", "scopes": ["talk"]}],
                       a2a={"scopes": ["talk", "talk"], "on_message": lambda *_: None})
    assert tuple(app.a2a.options["scopes"]) == ("talk",)
    for create in (
        lambda: app.tool("a", public=True, require_approval=True),
        lambda: app.tool("a", public=True, requiresApproval=True),
        lambda: app.tool("a", public=True, requires_approval=0),
        lambda: app.resource("urn:r", name="R", scope=["talk"]),
        lambda: app.prompt("a", scope=["talk"]),
    ):
        with pytest.raises(ConfigurationError):
            create()
    app.tool("ok", public=True, _meta={"example.org/hint": "public"})(lambda *_: {})
    app.resource("urn:r", name="R", description="A document", scopes=["talk"])(lambda *_: {})
    app.prompt("private", arguments=[], title="Title", scopes=["talk"])(lambda *_: {})
    assert not app.visible("resources") and not app.visible("prompts")
    limit = {"currency": "USD", "decimals": 2}
    for field in ({"per_window": 10}, {"perWindow": None}, {"perOperation": None}, {"windowSeconds": None}):
        with pytest.raises(ValueError):
            SpendBudget(MemoryStore(), [{**limit, **field}])
    with pytest.raises(ValueError):
        SpendBudget(MemoryStore(), [limit], allow_unconfigured_currencies="false")
    SpendBudget(MemoryStore(), [{**limit, "perWindow": 10}])
    asyncio.run(app.aclose())


def test_registration_rejects_invalid_text_and_metadata_depth():
    async def check():
        app = AgentGateway(**SITE, oauth=OAuthServer())
        try:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=app.url) as c:
                for raw in (br'{"redirect_uris":["https://example.org/"],"client_name":"\udfff"}',
                            br'{"redirect_uris":["https://example.org/\ud800"]}',
                            b'{"redirect_uris":' + b"[" * 1200 + b"]" * 1200 + b"}"):
                    res = await c.post("/oauth/register", content=raw, headers={"content-type": "application/json"})
                    assert res.status_code == 400 and res.json()["error"].startswith("invalid_")
                assert (await c.post("/oauth/register", json={"redirect_uris": ["https://example.org/"]})).status_code == 201
        finally:
            await app.aclose()
    asyncio.run(check())


def test_approval_review_supports_deep_arguments_and_legacy_text():
    async def check():
        gate = ApprovalGate()
        app = AgentGateway(**SITE, approvals=gate)
        owner = Principal("buyer", "Alice")
        try:
            value = "🍞"
            for _ in range(66):
                value = [value]
            request = await gate.check(owner, "order", {"basket": value})
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=app.url) as c:
                res = await c.get("/approvals/" + request["id"])
                assert res.status_code == 200 and "🍞" in res.text
                # Older records may contain text that cannot be encoded in UTF-8.
                key = "approval:" + request["id"]
                record = await gate.store.get(key)
                record["args"] = {"note": "\ud800"}
                await gate.store.set(key, record)
                res = await c.get("/approvals/" + request["id"])
                assert res.status_code == 200 and r"\ud800" in res.text
            with pytest.raises(ValueError):
                await gate.check(owner, "order", {"bad": "\ud800"})
        finally:
            await app.aclose()
    asyncio.run(check())


def test_journal_migration_identifies_bad_rows_without_touching_them(tmp_path, capsys):
    path = tmp_path / "old.sqlite"

    async def seed():
        async with SQLiteStore(path) as store:
            for key in "az":
                await store.set("operations:" + key, {"id": key, "status": "failed"})
    asyncio.run(seed())
    damaged = [r'{"id":"b","status":"failed","error":"\ud800"}',
               r'{"id":"c","status":"pending","status":"failed"}',
               r'{"id":1,"status":"failed"}', "{"]
    db = sqlite3.connect(path)
    try:
        db.executemany("INSERT INTO agentgate_state (key, value) VALUES (?, ?)",
                       [("operations:" + key, raw) for key, raw in zip("bcde", damaged, strict=True)])
        db.commit()
        args = ["--store", "sqlite", "--file", str(path), "--to", "op"]
        for apply in (False, True):
            assert asyncio.run(_migration_cli.run(args + (["--apply"] if apply else []))) == 0
            io = capsys.readouterr()
            assert "2 record(s)" in io.out and "4 skipped" in io.out
            assert all("operations:" + key in io.err for key in "bcde")
            rows = db.execute("SELECT key FROM agentgate_state WHERE key LIKE 'operations:op:%' ORDER BY key")
            assert [row[0] for row in rows] == (["operations:op:a", "operations:op:z"] if apply else [])
        assert db.execute("SELECT value FROM agentgate_state WHERE key='operations:b'").fetchone()[0] == damaged[0]
    finally:
        db.close()


def test_migration_keeps_payment_fence_on_damaged_row_and_surfaces_io_failure():
    async def check():
        store = MemoryStore()
        await store.set("operations:op:a", {"id": "a", "status": "succeeded"})
        await store.set("operations:op:pay2:x", {"id": 3})
        result = await migrate_operations(store, "legacy", apply=True)
        assert not result["applied"] and result["blocked"][0]["state"] == "unresolved"
        assert await store.get("operations:a") is None

        async def unavailable(_):
            raise ConnectionError("lost store")
        store.get = unavailable
        with pytest.raises(ConnectionError):
            await migrate_operations(store, "legacy", apply=True)
    asyncio.run(check())


@pytest.mark.parametrize("code", ["23505", "42P07", "42710"])
def test_postgres_initialization_retries_and_rechecks_concurrent_ddl(code):
    class Pool:
        created = False
        offline = True

        async def fetch(self, sql, *args):
            if self.offline:
                self.offline = False
                raise ConnectionError("temporarily unavailable")
            if "to_regclass" in sql:
                return [(args[0] if self.created else None,)]
            if sql.startswith("CREATE"):
                self.created = True
                race = RuntimeError("other worker initialized")
                race.sqlstate = code
                raise race
            return [(json.dumps("ready"), None)]

    async def check():
        store = PostgresStore(Pool())
        with pytest.raises(ConnectionError):
            await store.get("test")
        assert await store.get("test") == "ready"
    asyncio.run(check())

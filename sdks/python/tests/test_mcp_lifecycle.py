"""Verify lifecycle behavior without a network or browser."""
import asyncio
import json

import httpx
import pytest
from starlette.requests import Request

from agentgate_connect import AgentGateway, ConfigurationError


SITE = "https://local.example"


def client(g):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=g), base_url=SITE)


def rpc(method, rid=1, **params):
    return dict(jsonrpc="2.0", id=rid, method=method, params=params)


async def initialize(c, key=None):
    res = await c.post("/mcp", json=rpc("initialize"), headers={"x-api-key": key} if key else {})
    return res.headers["mcp-session-id"]


def test_error_projection_does_not_mutate_a_cached_approval_notice():
    notice = {
        "isError": True,
        "structuredContent": {"approval": {"status": "pending"}},
        "_meta": {"host": True},
    }

    class CachedApproval:
        def mount(self, gateway):
            pass

        async def authorize(self, info, args, ctx, params, modern):
            return notice

    async def run():
        g = AgentGateway(name="shop", url=SITE, approvals=CachedApproval())

        @g.tool("quote", public=True, output_schema={"type": "object"})
        async def quote(args, ctx):
            pytest.fail("A pending approval must stop the handler")

        async with client(g) as c:
            for rid in (1, 2):
                res = await c.post("/mcp", json=rpc("tools/call", rid, name="quote"))
                wire = res.json()["result"]
                assert "structuredContent" not in wire
                assert wire["_meta"]["io.github.bdbrown4.agentgate/errorData"] == {
                    "approval": {"status": "pending"}
                }
                assert notice["_meta"] == {"host": True}
                assert "structuredContent" in notice
        await g.aclose()

    asyncio.run(run())


def test_anonymous_and_authenticated_session_limits_are_isolated():
    async def run():
        g = AgentGateway(name="shop", url=SITE, max_sessions=3, max_sessions_per_principal=2,
                         keys=[{"key": "one"}, {"key": "two"}])
        async with client(g) as c:
            owner = await initialize(c, "one")
            a, b = await initialize(c), await initialize(c)
            assert (await c.post("/mcp", json=rpc("ping"), headers={"mcp-session-id": a})).status_code == 200
            d = await initialize(c)
            assert set(g.mcp.ids()) == {owner, a, d}
            assert (await c.post("/mcp", json=rpc("ping"), headers={"mcp-session-id": b})).status_code == 404
            res = await c.post("/mcp", json=rpc("initialize"), headers={"x-api-key": "two"})
            assert "mcp-session-id" not in res.headers and res.json()["error"]["code"] == -32000
            assert (await c.post("/mcp", json=rpc("ping"),
                                 headers={"x-api-key": "one", "mcp-session-id": owner})).status_code == 200
        await g.aclose()

    with pytest.raises(ConfigurationError):
        AgentGateway(name="shop", url=SITE, max_sessions_per_principal=0)
    asyncio.run(run())


def test_stream_pins_session_and_drains_without_waiting_for_keepalive():
    async def run():
        g = AgentGateway(name="shop", url=SITE, max_sessions=1)
        async with client(g) as c:
            sid = await initialize(c)
            req = Request(dict(type="http", method="GET", scheme="https", path="/mcp", query_string=b"",
                               headers=[(b"host", b"local.example"), (b"accept", b"application/json"),
                                        (b"accept", b"text/event-stream"), (b"mcp-session-id", sid.encode())]))
            res = await g.handle(req)
            stream = res.body_iterator
            assert "connected" in await anext(stream)
            assert (await c.post("/mcp", json=rpc("initialize"))).json()["error"]["code"] == -32000
            g.mcp.close_all()
            assert await anext(stream, None) is None
            assert not g.mcp.ids()
            assert (await c.post("/mcp", json=rpc("initialize"))).json()["error"]["code"] == -32000

    asyncio.run(asyncio.wait_for(run(), 3))


def test_slow_tool_can_observe_cancellation_and_cleanup_before_forced_stop():
    async def run():
        g = AgentGateway(name="shop", url=SITE, max_sessions=1)
        started, cleaned = asyncio.Event(), asyncio.Event()

        @g.tool("work", public=True)
        async def work(_, ctx):
            started.set()
            await ctx.canceled.wait()
            await asyncio.sleep(.01)
            cleaned.set()
            return {"content": []}

        async with client(g) as c:
            sid = await initialize(c)
            headers = {"mcp-session-id": sid}
            pending = asyncio.create_task(c.post("/mcp", json=rpc("tools/call", name="work"), headers=headers))
            await started.wait()
            assert (await c.post("/mcp", json=rpc("initialize"))).json()["error"]["code"] == -32000
            await c.post("/mcp", json=rpc("notifications/cancelled", rid=2, requestId=1), headers=headers)
            assert (await pending).status_code == 202
            await cleaned.wait()
            assert await initialize(c) != sid

    asyncio.run(asyncio.wait_for(run(), 3))


def test_cancelled_dependency_is_a_tool_failure_and_ends_even_a_busy_progress_stream():
    async def run():
        g = AgentGateway(name="shop", url=SITE)

        @g.tool("unavailable", public=True)
        async def unavailable(_, ctx):
            for i in range(200):
                ctx.progress(i)
            await asyncio.sleep(0)
            raise asyncio.CancelledError()

        async with client(g) as c:
            payload = rpc("tools/call", name="unavailable", _meta={"progressToken": "test"})
            for accept in ("application/json", "text/event-stream"):
                res = await c.post("/mcp", json=payload, headers={"accept": accept})
                assert res.status_code == 200
                if accept == "application/json":
                    answer = res.json()
                else:
                    answer = json.loads([line[6:] for line in res.text.splitlines() if line.startswith("data: ")][-1])
                assert answer["result"]["isError"] is True
                assert answer["result"]["content"][0]["text"] == "Tool failed"
        await g.aclose()
    asyncio.run(asyncio.wait_for(run(), 3))


def test_invalid_envelopes_fail_before_execution_and_legacy_replies_isolate_errors():
    async def run():
        calls = []
        g = AgentGateway(name="shop", url=SITE)

        @g.tool("note", public=True)
        async def note(args, ctx):
            calls.append(ctx.request_id)
            return {"text": "\ud800" if ctx.request_id == 2 else "ok"}

        @g.prompt("plan", arguments=[{"name": "day", "required": True}, {"name": "area"}])
        async def plan(args):
            calls.append(args)
            return {"messages": []}

        @g.prompt("optional")
        async def optional(args):
            calls.append(args)
            return {"messages": []}

        async with client(g) as c:
            payload = rpc("tools/call", name="note")
            for key in ("mcp-name", "mcp-method", "mcp-protocol-version"):
                res = await c.post("/mcp", json=payload, headers=[(key, "one"), (key, "two")])
                assert res.status_code == 400
            invalid = json.dumps([payload, rpc("tools/call", name="note", arguments={"v": "\ud800"})])
            res = await c.post("/mcp", content=invalid)
            assert res.status_code == 400 and res.json()["error"]["code"] == -32700
            assert not calls
            missing = await c.post("/mcp", json=rpc("prompts/get", name="plan", arguments=None))
            assert missing.json()["error"]["message"] == "Missing required argument for plan: day"
            assert not calls
            await c.post("/mcp", json=rpc("prompts/get", name="optional", arguments=None))
            await c.post("/mcp", json=rpc("prompts/get", name="plan", arguments={"day": "Fri"}))
            assert calls == [{}, {"day": "Fri"}]
            batch = await c.post("/mcp", json=[payload, rpc("tools/call", 2, name="note")])
            first, second = batch.json()
            assert first["result"]["structuredContent"] == {"text": "ok"}
            assert second["result"]["isError"] is True
    asyncio.run(run())

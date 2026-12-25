"""A2A lifecycle, version conversion and delegated ownership, entirely in process."""
import asyncio
from copy import deepcopy
import json

import httpx
import pytest
from starlette.requests import Request

from agentgate_connect import (
    AgentGateway, ConfigurationError, MemoryStore, MemoryTaskStore, Principal, StateTaskStore,
    create_federated_gateway,
)


SITE = "https://gateway.example"
ALICE = Principal("alice", "Alice", ("work",))
MESSAGE = {"role": "user", "parts": [{"kind": "text", "text": "one"}]}


def gateway(handler, **options):
    return AgentGateway(name="Tasks", url=SITE, keys=[{"key": "fixture"}],
                        a2a={"on_message": handler, **options})


def task(identifier="work", state="working", **fields):
    return dict(kind="task", id=identifier, status={"state": state}, **fields)


def continuation(tid="work"):
    return {"message": dict(MESSAGE, taskId=tid)}


async def request(g, method, params=None, *, who=ALICE, version="0.3"):
    async def receive():
        rpc = {"jsonrpc": "2.0", "id": 1, "method": method,
               "params": params if params is not None else {"message": MESSAGE}}
        return {"type": "http.request", "body": json.dumps(rpc).encode()}

    req = Request({"type": "http", "method": "POST", "path": "/a2a",
                   "headers": [(b"a2a-version", version.encode())]}, receive)
    return await g.a2a.handle(req, who)


async def rpc(*args, expected=None, **kwargs):
    response = await request(*args, **kwargs)
    doc = json.loads(response.body)
    assert doc["id"] == 1
    if expected:
        assert doc["error"]["code"] == expected, doc
        return doc["error"]
    assert "error" not in doc, doc
    return doc["result"]


async def event(response):
    frame = await anext(response.body_iterator)
    return json.loads(frame.removeprefix("data: "))["result"]


def test_cancel_initial_stream_and_every_continuation_returns_committed_terminal():
    async def run():
        entered, stopped = asyncio.Queue(), asyncio.Queue()

        async def handler(msg, ctx):
            async def start():
                yield task()
                await ctx.canceled.wait()
                stopped.put_nowait("initial")
                yield task(state="completed")

            if not msg.get("taskId"):
                return start()
            entered.put_nowait(True)
            await ctx.canceled.wait()
            stopped.put_nowait("continuation")
            return task(state="completed")

        g = gateway(handler)
        stream = await request(g, "message/stream")
        assert (await event(stream))["id"] == "work"
        waiting = [asyncio.create_task(rpc(g, "message/send", continuation())) for _ in range(2)]
        for _ in waiting:
            await entered.get()
        snapshot = await rpc(g, "tasks/cancel", {"id": "work"})
        assert snapshot["status"]["state"] == "canceled"
        assert await event(stream) == snapshot
        assert await asyncio.gather(*waiting) == [snapshot, snapshot]
        assert sorted(stopped.get_nowait() for _ in range(3)) == ["continuation", "continuation", "initial"]
        assert await rpc(g, "tasks/get", {"id": "work"}) == snapshot
        await rpc(g, "tasks/cancel", {"id": "work"}, expected=-32002)
        assert [v async for v in stream.body_iterator] == []
        await g.drain()
        assert not g.a2a.inflight and not g.a2a._locks

    asyncio.run(asyncio.wait_for(run(), 4))


def test_cancel_stops_blocked_continuation_and_legacy_stream_returns_canceled():
    async def run():
        blocked, stopped = asyncio.Event(), asyncio.Event()

        async def handler(msg, ctx):
            if "taskId" not in msg:
                return task()
            try:
                blocked.set()
                await asyncio.Event().wait()
            finally:
                stopped.set()

        g = gateway(handler)
        await rpc(g, "message/send")
        stream = await request(g, "message/stream", continuation())
        await blocked.wait()
        snapshot = await rpc(g, "tasks/cancel", {"id": "work"})
        assert await event(stream) == snapshot
        assert stopped.is_set()
        await g.drain()

    asyncio.run(asyncio.wait_for(run(), 4))


@pytest.mark.parametrize("streaming", [True, False])
def test_client_disconnect_keeps_accepted_updates_and_releases_full_stream_queue(streaming):
    async def run():
        started, release = asyncio.Event(), asyncio.Event()

        async def handler(msg, ctx):
            async def updates():
                yield task()
                for i in range(100):
                    yield {"kind": "artifact-update", "taskId": "work",
                           "artifact": {"artifactId": str(i), "parts": [{"kind": "text", "text": "ok"}]}}
                assert not ctx.canceled.is_set()
                yield {"kind": "status-update", "taskId": "work", "status": {"state": "completed"}}

            if streaming:
                return updates()
            started.set()
            await release.wait()
            assert not ctx.canceled.is_set()
            return task(state="completed")

        g = gateway(handler)
        if streaming:
            stream = await request(g, "message/stream")
            assert (await event(stream))["kind"] == "task"
            await stream.body_iterator.aclose()
        else:
            client = asyncio.create_task(rpc(g, "message/send"))
            await started.wait()
            client.cancel()
            with pytest.raises(asyncio.CancelledError):
                await client
            release.set()
        await g.drain()
        seen = await rpc(g, "tasks/get", {"id": "work"})
        assert seen["status"]["state"] == "completed"
        if streaming:
            assert len(seen["artifacts"]) == 100

    asyncio.run(asyncio.wait_for(run(), 6))


def test_cancel_on_other_replica_wins_over_late_completion():
    async def run():
        state = MemoryStore()
        release = asyncio.Event()

        async def handler(msg, ctx):
            yield task()
            await release.wait()
            yield task(state="completed")

        g = gateway(handler, store=StateTaskStore(state))
        other = gateway(handler, store=StateTaskStore(state))
        stream = await request(g, "message/stream")
        assert (await event(stream))["id"] == "work"
        canceled = await rpc(other, "tasks/cancel", {"id": "work"})
        release.set()
        assert await event(stream) == canceled
        await g.drain()
        assert await rpc(g, "tasks/get", {"id": "work"}) == canceled

    asyncio.run(asyncio.wait_for(run(), 4))


def test_named_task_requires_owner_tenant_scope_and_nonterminal_state():
    async def run():
        calls = []

        async def handler(msg, ctx):
            calls.append(msg)
            return task(metadata={"owner": "forged", "tenant": "forged"})

        g = gateway(handler, scopes=["work"])
        await rpc(g, "message/send", continuation(), expected=-32001)
        await rpc(g, "message/send")
        for caller in (Principal("bob", "alice", ("work",)), Principal("alice", "Alice", ("work",), tenant="B"),
                       Principal("alice", "Alice")):
            for verb in ("tasks/get", "tasks/cancel"):
                await rpc(g, verb, {"id": "work"}, who=caller, expected=-32001)
            await rpc(g, "message/send", continuation(), who=caller, expected=-32001 if caller.scopes else -32600)
        seen = await rpc(g, "tasks/get", {"id": "work"})
        assert seen["metadata"] == {"owner": ALICE.id}
        await rpc(g, "tasks/cancel", {"id": "work"})
        await rpc(g, "message/send", continuation(), expected=-32004)
        assert calls == [MESSAGE]

    asyncio.run(asyncio.wait_for(run(), 4))


def test_unrelated_store_calls_do_not_block_cancellation():
    async def run():
        blocked, release = asyncio.Event(), asyncio.Event()

        class PausingStore:
            def __init__(self):
                self.tasks = MemoryTaskStore()

            async def get(self, tid):
                if tid == "slow":
                    blocked.set()
                    await release.wait()
                return await self.tasks.get(tid)

            async def set(self, value):
                await self.tasks.set(value)

        g = gateway(None, store=PausingStore())
        await g.a2a._persist(task("fast"), ALICE)
        slow = asyncio.create_task(g.a2a._persist(task("slow"), ALICE))
        await blocked.wait()
        try:
            canceled = await rpc(g, "tasks/cancel", {"id": "fast"})
            assert canceled["status"]["state"] == "canceled"
        finally:
            release.set()
            await slow

    asyncio.run(asyncio.wait_for(run(), 3))


def artifact(identifier, text, append=False):
    return {"kind": "artifact-update", "taskId": "work", "append": append,
            "artifact": {"artifactId": identifier, "parts": [{"kind": "text", "text": text}]}}


def test_compare_and_set_retains_all_concurrent_artifacts_and_merges_chunks():
    async def run():
        class Interleaved(MemoryStore):
            retries = 0

            async def compare_and_set(self, *args):
                # Force two workers to encounter the same previous snapshot.
                await asyncio.sleep(0)
                success = await super().compare_and_set(*args)
                if not success:
                    self.retries += 1
                return success

        store = Interleaved()
        a, b = (gateway(None, store=StateTaskStore(store)).a2a for _ in range(2))
        await a._persist(task(artifacts=None), ALICE)

        async def write(worker, namespace):
            for i in range(40):
                await worker._persist(artifact(f"{namespace}{i}", "item"), ALICE)

        await asyncio.gather(write(a, "a"), write(b, "b"))
        assert store.retries
        await a._persist(artifact("a0", "Hel"), ALICE)
        await b._persist(artifact("a0", "lo", True), ALICE)
        await a._persist(artifact("a0", " world", True), ALICE)
        saved = await b.store.get("work")
        assert len(saved["artifacts"]) == 80
        rows = {item["artifactId"]: item for item in saved["artifacts"]}
        assert len(rows) == 80
        assert [p["text"] for p in rows["a0"]["parts"]] == ["Hel", "lo", " world"]

    asyncio.run(asyncio.wait_for(run(), 8))


def test_memory_store_isolates_clients_without_recopying_previous_chunks():
    async def run():
        copied = []

        class Counted(dict):
            def __deepcopy__(self, memo):
                copied.append(1)
                return Counted(deepcopy(dict(self), memo))

        g = gateway(None)
        await g.a2a._persist(task(), ALICE)
        for i in range(500):
            item = artifact(str(i), "saved")
            item["artifact"]["parts"][0] = Counted(item["artifact"]["parts"][0])
            await g.a2a._persist(item, ALICE)
            item["artifact"]["parts"][0]["text"] = "changed"
        assert len(copied) == 500
        store = g.a2a.store
        original = await store.get("work")
        assert all(a["parts"][0]["text"] == "saved" for a in original["artifacts"])
        original["artifacts"].clear()
        assert len((await store.get("work"))["artifacts"]) == 500
        await store.set(original)
        original["metadata"]["owner"] = "changed"
        assert (await store.get("work"))["metadata"]["owner"] == ALICE.id

    asyncio.run(run())


def test_part_translation_keeps_file_details_and_metadata_with_optional_nulls():
    async def run():
        expected = [
            {"kind": "text", "text": "", "metadata": {"idx": 0}},
            {"kind": "data", "data": {"item": 1}, "metadata": {"idx": 1}},
            {"kind": "file", "file": {"bytes": "c2FtcGxl", "name": "note.txt", "mimeType": "text/plain"},
             "metadata": {"idx": 2}},
            {"kind": "file", "file": {"uri": "https://files.example/item", "name": "a.txt",
                                      "mimeType": "text/plain"}, "metadata": {}},
        ]
        modern = [
            {"text": "", "metadata": {"idx": 0}},
            {"data": {"item": 1}, "metadata": {"idx": 1}},
            {"raw": "c2FtcGxl", "filename": "note.txt", "mediaType": "text/plain", "metadata": {"idx": 2}},
            {"url": "https://files.example/item", "filename": "a.txt", "mediaType": "text/plain", "metadata": {}},
        ]
        nullable = [dict({"text": None, "data": None, "url": None, "raw": None}, **p) for p in modern]

        async def echo(msg, ctx):
            assert msg["role"] == "user" and msg["parts"] == expected
            msg["parts"][2]["file"]["uri"] = None
            return dict(kind="message", role="agent", parts=msg["parts"])

        g = gateway(echo)
        reply = await rpc(g, "SendMessage", {"message": {"role": "ROLE_USER", "parts": nullable}}, version="1.0")
        assert reply["message"]["parts"] == modern
        assert reply["message"]["role"] == "ROLE_AGENT"

    asyncio.run(run())


def test_versions_history_projection_and_modern_card():
    async def run():
        calls = []
        history = [dict(MESSAGE, messageId=str(i)) for i in range(2)]

        async def handler(msg, ctx):
            calls.append(msg)
            return {**task(metadata=None, history=history, artifacts=None),
                    "status": {"state": "working", "message": None}}

        g = gateway(handler)
        modern = g.a2a.card(True)
        assert modern["securitySchemes"] == {
            "apiKey": {"apiKeySecurityScheme": {"name": "X-API-Key", "location": "header"}},
            "bearer": {"httpAuthSecurityScheme": {"scheme": "bearer"}},
        }
        assert modern["securityRequirements"] == [
            {"schemes": {"apiKey": {"list": []}}}, {"schemes": {"bearer": {"list": []}}}]
        assert g.a2a.card()["security"] == [{"apiKey": []}, {"bearer": []}]
        for version in ("2.0", "99", "invalid"):
            await rpc(g, "SendMessage", version=version, expected=-32009)
        assert not calls
        for limit in (0, 1):
            params = {"message": MESSAGE, "configuration": {"historyLength": limit}}
            sent = await rpc(g, "message/send", params)
            assert sent.get("history", []) == (history[-1:] if limit else [])
            stream = await request(g, "SendStreamingMessage", params, version="1.1")
            modern = (await event(stream))["task"]
            assert [m["messageId"] for m in modern.get("history", [])] == (["1"] if limit else [])
            assert [v async for v in stream.body_iterator] == []
            assert (await rpc(g, "tasks/get", {"id": "work"}))["history"] == history
        await g.drain()

    asyncio.run(asyncio.wait_for(run(), 4))


@pytest.mark.parametrize("version", ["0.3", "1.0"])
def test_delegated_nulls_legacy_endpoint_and_owner_survive_other_worker(version):
    async def run():
        state = MemoryStore()
        calls = []

        async def exchange(req):
            if req.method == "GET":
                return httpx.Response(200, json={"skills": [{"id": "plan", "name": "Plan", "description": "Test"}]})
            body = json.loads(req.content)
            method = body["method"]
            calls.append(method)
            record = task("remote-id", history=None, artifacts=None, contextId=None, metadata={"owner": "remote"})
            if version == "1.0":
                record.pop("kind")
                record["status"]["state"] = "TASK_STATE_WORKING"
                if method == "SendMessage":
                    record = {"task": record, "message": None}
            record.setdefault("metadata", None)
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": record})

        source = {"namespace": "help", "skills": ["plan"], "url": "https://HELP.example:443",
                  "version": version, "fetch": exchange, "public": True}

        async def replica():
            return await create_federated_gateway({"name": "Tasks", "url": SITE, "state": state}, {"a2a": [source]})

        a, b = await replica(), await replica()
        user = Principal("alice", "Alice", tenant="A")
        message = dict(MESSAGE, contextId=None, messageId=None, taskId=None,
                       metadata={"agentgate.skill": "help__plan"})
        first = await rpc(a, "message/send", {"message": message}, who=user)
        tid = first["id"]
        assert tid.startswith("agf-task-")
        assert first["metadata"] == {"owner": "alice", "tenant": "A"}
        assert "remote-id" not in str(first)
        key = f"federation:a2a:{SITE}/a2a:{tid}"
        binding = await state.get(key)
        assert binding["endpoint"] == "https://help.example/"
        # Older TypeScript workers stored endpoints before URL normalization.
        await state.set(key, dict(binding, endpoint="https://HELP.example:443"))
        for other in (Principal("bob", "Alice", tenant="A"), Principal("alice", "Alice", tenant="B")):
            await rpc(b, "tasks/get", {"id": tid}, who=other, expected=-32001)
            await rpc(b, "message/send", continuation(tid), who=other, expected=-32001)
        assert len(calls) == 1
        assert await rpc(b, "tasks/get", {"id": tid}, who=user) == first
        assert await rpc(b, "message/send", continuation(tid), who=user) == first
        assert calls == (["SendMessage", "GetTask", "GetTask", "SendMessage"] if version == "1.0" else
                         ["message/send", "tasks/get", "tasks/get", "message/send"])
        # The same selector on a different service must still be refused.
        await state.set(key, dict(binding, endpoint="https://other.example"))
        await rpc(b, "tasks/get", {"id": tid}, who=user, expected=-32001)
        assert len(calls) == 4

    asyncio.run(asyncio.wait_for(run(), 4))


def test_duplicate_composite_selector_rejected_before_discovery():
    async def run():
        calls = []

        async def exchange(req):
            calls.append(req)

        common = {"url": "https://help.example", "public": True, "fetch": exchange}
        config = {"a2a": [dict(common, namespace="a_", skills=["plan"]),
                          dict(common, namespace="a", skills=["_plan"])]}
        with pytest.raises(ConfigurationError):
            await create_federated_gateway({"name": "Tasks", "url": SITE}, config)
        assert not calls

    asyncio.run(run())


def test_disconnected_stream_without_a_task_stops():
    async def run():
        finished = asyncio.Event()

        async def handler(msg, ctx):
            try:
                yield dict(MESSAGE, kind="message", role="agent")
                await ctx.canceled.wait()
            finally:
                finished.set()

        g = gateway(handler)
        stream = await request(g, "message/stream")
        assert (await event(stream))["kind"] == "message"
        await stream.body_iterator.aclose()
        await finished.wait()
        await g.drain()
        assert not g.a2a.inflight

    asyncio.run(asyncio.wait_for(run(), 4))


def test_reserved_terminal_task_access_after_delegation_changes():
    async def run():
        state = MemoryStore()
        seen = []

        async def exchange(req):
            if req.method == "GET":
                return httpx.Response(200, json={"skills": [{"id": "plan", "name": "Plan", "description": "Test"}]})
            doc = json.loads(req.content)
            seen.append(doc["method"])
            value = task("remote", "completed")
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": doc["id"], "result": value})

        source = {"namespace": "worker", "skills": ["plan"], "url": "https://worker.example",
                  "fetch": exchange, "scopes": ["work"]}

        async def worker(peer):
            options = {"name": "Tasks", "url": SITE, "state": state, "keys": [{"key": "fixture"}],
                       "a2a": {"store": StateTaskStore(state)}}
            return await create_federated_gateway(options, {"a2a": [peer] if peer else []})

        original = await worker(source)
        sent = await rpc(original, "message/send",
                         {"message": dict(MESSAGE, metadata={"agentgate.skill": "worker__plan"})})
        tid = sent["id"]
        for peer in (None, dict(source, url="https://other.example"), dict(source, scopes=["other"])):
            blocked = await worker(peer)
            for method in ("tasks/get", "tasks/cancel"):
                await rpc(blocked, method, {"id": tid}, expected=-32001)
            await rpc(blocked, "message/send", continuation(tid), expected=-32001)
        assert seen == ["message/send"]

    asyncio.run(asyncio.wait_for(run(), 4))

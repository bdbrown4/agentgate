"""Exercise the standalone entry points on in-memory clients and private files."""
import asyncio
import json
import os
import socket
import sys

import httpx
import pytest

from agentgate_connect import AgentGateway
from agentgate_connect import __main__ as cli
from agentgate_connect import _connect_cli, _migration_cli, _starter_cli
from agentgate_connect._http_pool import USER_AGENT, tls_context
from agentgate_connect._standalone import Standalone, local_listener
from agentgate_connect._standalone_api import _Transport


def config(tmp_path, **options):
    doc = {"openapi": "3.1.0", "paths": {"/item": {"get": {"operationId": "item"}}}}
    (tmp_path / "api.json").write_text(json.dumps(doc))
    path = tmp_path / "private.json"
    settings = dict(version=1, site={"name": "Fixture", "url": "https://fixture.invalid"},
                    openapi=[dict(namespace="stock", url="http://127.0.0.1:9000", document="api.json",
                                  allowLoopback=True, operations={"item": {"public": True}})])
    path.write_text(json.dumps({**settings, **options}))
    return path


@pytest.mark.parametrize("trust", [None, False, True])
def test_proxy_address_separates_limits_only_when_enabled(tmp_path, trust):
    async def run():
        limit = {"max": 1}
        if trust is not None:
            limit["trustProxy"] = trust
        plan = Standalone(config(tmp_path, rateLimit=limit), False)
        app = await plan.gateway(host="127.0.0.1", port=8123)
        try:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                         base_url="http://localhost:8123") as client:
                async def probe(address):
                    return (await client.get("/agents.md", headers={"X-Forwarded-For": address})).status_code

                assert await probe("192.0.2.1, 192.0.2.2") == 200
                assert await probe("192.0.2.3, 192.0.2.2") == 429
                assert await probe("192.0.2.1, 192.0.2.4") == (200 if trust else 429)
        finally:
            await app.aclose()

    asyncio.run(run())


@pytest.mark.parametrize("host, port, expected", [("127.0.0.1", 8123, 200), ("::1", 8123, 200),
                                                 ("127.0.0.1", 80, 200), ("0.0.0.0", 8123, 403)])
def test_loopback_listener_permits_only_its_own_localhost_port(host, port, expected):
    async def run():
        app = AgentGateway(name="Fixture", url="https://fixture.invalid", **local_listener(host, port))
        base = "http://localhost" + (f":{port}" if port != 80 else "")
        request = dict(jsonrpc="2.0", id=1, method="tools/list", params={})
        try:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=base) as client:
                async def probe(**headers):
                    return (await client.post("/mcp", headers=headers, json=request)).status_code

                assert await probe(origin=base) == expected
                assert await probe(origin="http://localhost:7890") == 403
                assert await probe(host="localhost:7890") == 403
                assert await probe(origin="http://other.invalid") == 403
        finally:
            await app.aclose()

    asyncio.run(run())


def test_connect_errors_are_distinct_and_redacted(tmp_path, monkeypatch, capsys):
    key = "AGENTGATE_TEST_FICTITIOUS"
    example = dict(name="friend", scopes=["read"], keyEnv=key)
    monkeypatch.setenv(key, "do-not-print")

    def check(settings, expected):
        path = config(tmp_path, **settings)
        assert asyncio.run(_connect_cli.run([str(path), "--check"])) == 1
        output = capsys.readouterr().err
        assert expected in output
        assert all(x not in output for x in ("do-not-print", str(tmp_path), "private.json"))

    check({"do-not-print": 123}, "Unknown field")
    check({"version": 2}, "version 1")
    check({"rateLimit": {"trustProxy": 1}}, "boolean trustProxy")
    check({"clients": [example]}, "Missing or invalid credential in " + key)
    check({"clients": [{**example, "keyEnv": "do-not-print"}]}, "AGENTGATE_ environment")
    check({"openapi": []}, "at least one source")
    assert asyncio.run(_connect_cli.run([str(tmp_path / "do-not-print.json")])) == 1
    output = capsys.readouterr().err
    assert "Cannot read" in output and "do-not-print" not in output


def test_connect_check_closes_gateway_after_discovery(tmp_path, monkeypatch):
    closed = []
    original = AgentGateway.aclose

    async def close(self):
        await original(self)
        closed.append(self.name)

    monkeypatch.setattr(AgentGateway, "aclose", close)
    assert asyncio.run(_connect_cli.run([str(config(tmp_path)), "--check"])) == 0
    assert closed == ["Fixture"]


@pytest.mark.parametrize("args,code", [([], 2), (["doctor"], 2), (["help"], 0), (["doctor", "help"], 0)])
def test_doctor_requires_a_target_except_for_explicit_help(args, code, monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["agentgate-doctor-py", *args])
    assert cli.main() == code
    out, err = capsys.readouterr()
    assert "usage:" in (err if code else out)
    assert not (out if code else err)


@pytest.mark.parametrize("name,command", [("connect", _connect_cli), ("serve", _starter_cli)])
def test_ctrl_c_after_server_cleanup_is_a_success(name, command, monkeypatch, capsys):
    async def stopped(*_):
        # Simulate Uvicorn's re-raised SIGINT outside a background task.
        raise KeyboardInterrupt()

    monkeypatch.setattr(command, "run", stopped)
    monkeypatch.setattr(sys, "argv", ["agentgate-doctor-py", name])
    assert cli.main() == 0
    assert not capsys.readouterr().err


def test_shutdown_ends_idle_notification_stream_before_waiting_for_connections():
    async def run():
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            host, port = sock.getsockname()
            app = AgentGateway(name="Fixture", url=f"http://{host}:{port}")
            server = _connect_cli.server_for(app, host, port, announce=False)
            assert server.config.timeout_graceful_shutdown == 5
            task = asyncio.create_task(server.serve(sockets=[sock]))
            try:
                while not server.started:
                    assert not task.done()
                    await asyncio.sleep(.01)
                async with httpx.AsyncClient(base_url=app.url, trust_env=False) as client:
                    init = await client.post("/mcp", json={
                        "jsonrpc": "2.0", "id": 1, "method": "initialize",
                        "params": {"protocolVersion": "2025-11-25", "capabilities": {},
                                   "clientInfo": {"name": "fixture", "version": "1"}},
                    })
                    headers = {"accept": "text/event-stream", "mcp-session-id": init.headers["mcp-session-id"]}
                    async with client.stream("GET", "/mcp", headers=headers) as stream:
                        lines = stream.aiter_lines()
                        assert await anext(lines) == ": connected"
                        server.should_exit = True
                        # Keep the client open. Shutdown must release it without
                        # exhausting the five-second grace period.
                        await asyncio.wait_for(task, 3)
                        assert not app.mcp.ids()
                        assert not any([line async for line in lines])
            finally:
                server.should_exit = True
                if not task.done():
                    await task

    asyncio.run(asyncio.wait_for(run(), 10))


@pytest.mark.skipif(os.name != "nt", reason="Windows redirected console encoding")
def test_redirected_windows_report_uses_utf8(monkeypatch):
    import io
    from agentgate_connect._protocol import DoctorReport

    async def check(*args, **kwargs):
        report = DoctorReport("http")
        report.listed = ["抹茶"]
        return report

    buf = io.BytesIO()
    out = io.TextIOWrapper(buf, encoding="cp1252")
    monkeypatch.setattr(sys, "stdout", out)
    monkeypatch.setattr(sys, "argv", ["agentgate-doctor-py", "http://127.0.0.1/"])
    monkeypatch.setattr(cli.Doctor, "check", check)
    assert cli.main() == 0
    out.flush()
    assert "抹茶" in buf.getvalue().decode("utf-8")


@pytest.mark.parametrize("apply", [False, True])
def test_sqlite_migration_never_creates_a_mistyped_source(tmp_path, apply):
    missing = tmp_path / "not a database.sqlite"
    args = ["--store", "sqlite", "--to", "op", "--file", str(missing)] + (["--apply"] if apply else [])
    assert asyncio.run(_migration_cli.run(args)) == 1
    assert not missing.exists()


def test_body_deadline_protects_partial_requests_but_not_tool_runtime():
    async def incomplete():
        yield b"{"
        await asyncio.Event().wait()

    async def run():
        app = AgentGateway(name="Fixture", url="https://fixture.invalid", request_body_timeout=.025)

        @app.tool("slow", public=True, input_schema={"type": "object"})
        async def slow(args, ctx):
            await asyncio.sleep(.06)
            return {"content": [{"type": "text", "text": "ok"}]}

        try:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=app.url) as client:
                partial = await client.post("/mcp", content=incomplete(),
                                            headers={"content-type": "application/json"})
                assert partial.status_code == 408 and partial.headers["connection"] == "close"
                response = await client.post("/mcp", json=dict(jsonrpc="2.0", id=1, method="tools/call",
                                                               params={"name": "slow", "arguments": {}}))
                assert response.json()["result"]["content"][0]["text"] == "ok"
        finally:
            await app.aclose()

    asyncio.run(asyncio.wait_for(run(), 3))


def test_standalone_api_rejects_encoded_responses_before_reading_and_reuses_tls(monkeypatch):
    contexts, headers = [], []

    class Unreadable(httpx.AsyncByteStream):
        async def __aiter__(self):
            pytest.fail("compressed response must not be read")
            yield b""

    class LocalClient:
        def __init__(self, **options):
            contexts.append(options["verify"])

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def send(self, request, **options):
            headers.append(request.headers)
            if len(headers) == 1:
                return httpx.Response(200, headers={"content-type": "application/json", "content-encoding": "gzip"},
                                      stream=Unreadable())
            return httpx.Response(200, json={"ok": True})

    async def run():
        context = await tls_context()
        monkeypatch.setattr(httpx, "AsyncClient", LocalClient)
        source = {"url": "http://127.0.0.1:9000", "timeoutMs": 1000, "_pinPublic": False}
        transport = _Transport(source, "get", False)
        request = httpx.Request("GET", source["url"] + "/item")
        with pytest.raises(ValueError, match="Encoding"):
            await transport.handle_async_request(request)
        source["headers"] = lambda: {"User-Agent": "configured"}
        assert (await transport.handle_async_request(request)).json() == {"ok": True}
        assert contexts == [context, context]
        assert [h["user-agent"] for h in headers] == [USER_AGENT, "configured"]
        assert all(h["accept-encoding"] == "identity" for h in headers)

    asyncio.run(run())

"""Run a documented gateway in isolation and exercise it over loopback HTTP."""

from http.client import HTTPConnection
import json
import os
import secrets
from pathlib import Path
import socket
import subprocess
import tempfile
import time

from cli_peer import Peer
import try_oauth


def verify_server(folder: Path, command: list[str], request: str, language: str):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    environment = {**os.environ, "PORT": str(port), "DOTNET_NOLOGO": "1"}
    if request == "oauth":
        environment["AGENTGATE_DEMO_KEY"] = "local-" + secrets.token_urlsafe(32)
    for name in ("NODE_OPTIONS", "NODE_PATH", "AGENTGATE_TEST_INSTALL", "ASPNETCORE_URLS"):
        environment.pop(name, None)

    def fetch(path, body=None):
        conn = HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            headers = {"Accept": "application/json"}
            if body is not None:
                headers["Content-Type"] = "application/json"
            conn.request("POST" if body is not None else "GET", path, body=body, headers=headers)
            response = conn.getresponse()
            data = response.read()
            assert response.status == 200, (path, response.status, data[:500])
            return json.loads(data)
        finally:
            conn.close()

    with tempfile.TemporaryFile() as log:
        app = subprocess.Popen(command, cwd=folder, env=environment, stdin=subprocess.DEVNULL,
                               stdout=log, stderr=subprocess.STDOUT)
        try:
            until = time.monotonic() + 25
            while True:
                try:
                    catalog = fetch("/.well-known/ai-catalog.json")
                    break
                except (OSError, ConnectionError):
                    if app.poll() is not None or time.monotonic() > until:
                        raise
                    time.sleep(0.05)
            if request == "oauth":
                try_oauth.exercise(port, environment["AGENTGATE_DEMO_KEY"])
                return
            urls = [entry["url"] for entry in catalog["entries"]]
            assert origin + "/mcp/server-card" in urls and origin + "/.well-known/agent-card.json" not in urls, urls
            card = fetch("/mcp/server-card")
            assert card["remotes"][0]["url"] == origin + "/mcp"
            listing = fetch("/mcp", json.dumps(dict(jsonrpc="2.0", id=1, method="tools/list", params={})))
            tools = listing["result"]["tools"]
            assert [tool["name"] for tool in tools] == ["quote_cart"], tools
            assert tools[0]["annotations"]["readOnlyHint"] is True
            cli = Peer(language, folder)
            report = cli.run(origin, "--disable", "a2a", "--expect-tools", "quote_cart")
            assert not report["summary"]["warn"], report["checks"]
            assert report["toolCalls"] == 0
            assert report["assessments"]["connection"]["outcome"] == "ready"
            for surface in ("textOnly", "machineReadable", "connection"):
                assert report["assessments"][surface]["status"] == "pass", report["assessments"]
            response = fetch("/mcp", request)
            parsed = json.loads(request)
            assert response.get("id") == parsed["id"]
            assert response["result"]["structuredContent"] == dict(totalCents=2000, currency="USD", sliced=True), response
            for invalid in (0, 13, "2", True, 2.5):
                parsed["params"]["arguments"]["quantity"] = invalid
                refused = fetch("/mcp", json.dumps(parsed))
                assert refused.get("error", {}).get("code") == -32602, refused
        except Exception:
            if request != "oauth":
                log.seek(0)
                print(log.read()[-2500:].decode("utf-8", errors="replace"))
            raise
        finally:
            if app.poll() is None:
                app.terminate()
            try:
                app.wait(timeout=5)
            except subprocess.TimeoutExpired:
                app.kill()
                app.wait(timeout=5)

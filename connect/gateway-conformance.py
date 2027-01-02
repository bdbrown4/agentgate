"""Exercise a single standalone public gateway. No sidecar or service credentials."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
SUFFIX = ".exe" if os.name == "nt" else ""
RUST = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "sdks/rust/target"))
PROGRAMS = {
    "typescript": [shutil.which("node"), str(ROOT / "connect/gateway-reference.mjs")],
    "python": [sys.executable, str(ROOT / "sdks/python/examples/gateway.py")],
    "go": [str(ROOT / ("connect/artifacts/gateway-go" + SUFFIX))],
    "dotnet": [shutil.which("dotnet"), str(ROOT / "sdks/dotnet/PublicBakery/bin/Release/net10.0/PublicBakery.dll")],
    "rust": [str(RUST / ("debug/examples/gateway" + SUFFIX))],
}
VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
MCP = VERSIONS[0]
META = {"io.modelcontextprotocol/protocolVersion": MCP, "io.modelcontextprotocol/clientCapabilities": {}}
CARD = "/.well-known/mcp-server-card.json"
ALIAS = "/.well-known/mcp/server-card.json"
CATALOG = "/.well-known/ai-catalog.json"
AGENT = "/.well-known/agent-card.json"
NAME = "/mcp/server-card"
TYPE = "application/mcp-server-card+json"


class App:
    def __init__(self, language, port):
        self.language, self.port = language, port
        self.base = "http://127.0.0.1:" + str(port)
        self.secret = secrets.token_urlsafe(28)
        self.user = {"Authorization": "Bearer " + self.secret}
        self.requests = self.checks = 0

    def verify(self, valid, label):
        assert valid, (self.language, label)
        self.checks += 1

    def request(self, path, *, method="GET", headers=None, body=None, status=200, media=None):
        client = http.client.HTTPConnection("127.0.0.1", self.port, timeout=7)
        try:
            client.request(method, path, body=body, headers=headers or {})
            reply = client.getresponse()
            raw = reply.read(4 << 20)
            self.requests += 1
            self.verify(self.secret.encode() not in raw, "caller credential in response")
            self.verify(reply.status == status, (method, path, status, reply.status, raw[:220]))
            fields = {k.lower(): v for k, v in reply.getheaders()}
            if media:
                self.verify(fields.get("content-type", "").partition(";")[0] == media, (path, fields.get("content-type")))
            return fields, raw.decode("utf-8")
        finally:
            client.close()

    def doc(self, path, **kwargs):
        h, body = self.request(path, **kwargs)
        return h, json.loads(body)

    def rpc(self, method, params=None, *, modern=False, session=None, auth=False, headers=None,
            status=200, code=None, notify=False, rpc_id=1, stream=False, path="/mcp"):
        fields = {"content-type": "application/json", "accept": "text/event-stream" if stream else "application/json"}
        params = dict(params or {})
        if modern:
            fields.update({"mcp-protocol-version": MCP, "mcp-method": method})
            params.setdefault("_meta", META)
            if method in ("tools/call", "resources/read", "prompts/get"):
                fields["mcp-name"] = params.get("name", params.get("uri", ""))
        if session:
            fields["Mcp-Session-Id"] = session
        if auth:
            fields.update(self.user)
        fields.update({k.lower(): v for k, v in (headers or {}).items()})
        envelope = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notify:
            envelope["id"] = rpc_id
        reply, payload = self.request(path, method="POST", headers=fields, body=json.dumps(envelope), status=status)
        if notify or status in (401, 403):
            return reply, payload
        if stream:
            self.verify("text/event-stream" in reply["content-type"], "event stream")
            frames = [json.loads(line[5:]) for line in payload.splitlines() if line.startswith("data:") and line[5:].strip()]
            self.verify(bool(frames), "missing SSE frame")
            wire = frames[-1]
        else:
            self.verify("application/json" in reply["content-type"], "JSON-RPC content type")
            wire = json.loads(payload)
        self.verify(wire["jsonrpc"] == "2.0", method)
        if code is not None:
            self.verify(wire.get("error", {}).get("code") == code, (method, code, wire))
            return reply, wire["error"]
        self.verify(wire.get("id") == rpc_id and "result" in wire, (method, wire))
        result = wire["result"]
        if modern:
            self.verify(result["resultType"] == "complete", method)
            self.verify(result["_meta"]["io.modelcontextprotocol/serverInfo"]["name"] == "bakery", "server info")
        return reply, result


class GatewayDirectory(tempfile.TemporaryDirectory):
    """Windows can retain the gateway's cwd briefly after its launcher exits."""

    def cleanup(self):
        remove = super().cleanup
        for attempt in range(11):
            try:
                remove()
                return
            except PermissionError as exc:
                if getattr(exc, "winerror", None) != 32 or exc.filename != self.name or attempt == 10:
                    raise
                # TemporaryDirectory already removed the contents and detached
                # its finalizer. Only retry removing this exact, empty root.
                remove = Path(self.name).rmdir
                time.sleep(0.025)


@contextmanager
def serve(language, extra=None, command=None):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        app = App(language, sock.getsockname()[1])
    program = list(command or PROGRAMS[language])
    custom = os.environ.get("AGENTGATE_GATEWAY_" + language.upper())
    if custom:
        program[0] = custom
    with GatewayDirectory(prefix="agentgate-path-") as empty, tempfile.TemporaryFile() as log:
        # Keep OS runtime requirements. No ambient tokens, proxies, TS process or discovery services.
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            "SYSTEMROOT", "WINDIR", "HOME", "USERPROFILE", "TEMP", "TMPDIR", "TMP", "DOTNET_ROOT",
            "LANG", "PATHEXT", "AGENTGATE_REFERENCE"}}
        env.update(PORT=str(app.port), AGENTGATE_PREVIEW_TOKEN=app.secret, PATH=empty,
                   DOTNET_CLI_TELEMETRY_OPTOUT="1", DOTNET_NOLOGO="1", PYTHONUTF8="1")
        env.update(extra or {})
        assert program[0] and Path(program[0]).is_file(), program
        proc = subprocess.Popen(program, cwd=ROOT if language == "typescript" else empty, env=env,
                                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        try:
            for _ in range(250):
                if proc.poll() is not None:
                    log.seek(0)
                    raise RuntimeError(log.read(2048).decode(errors="replace").replace(app.secret, "[redacted]"))
                try:
                    with socket.create_connection(("127.0.0.1", app.port), timeout=.2):
                        break
                except OSError:
                    time.sleep(.08)
            else:
                raise TimeoutError("The gateway did not start")
            yield app
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(5)


SNAPSHOT = ROOT / "connect/gateway-contract.json"


def inventory(a):
    """Capture public wire data, never ids, cookies, timestamps or authorization."""
    inventory = {}
    for key, path, media, headers in [
        ("server", NAME, TYPE, {}), ("alias", ALIAS, TYPE, {}),
        ("tools", CARD, TYPE, {}), ("reader", CARD, TYPE, a.user),
        ("catalog", CATALOG, "application/ai-catalog+json", {}),
        ("agent", AGENT, "application/a2a-agent-card+json", {}),
        ("modernAgent", AGENT, "application/a2a-agent-card+json", {"a2a-version": "1.0"}),
    ]:
        h, payload = a.doc(path, media=media, headers=headers)
        a.verify(a.base + CATALOG in h["link"], "discovery link " + path)
        if path in (CARD, NAME, ALIAS):
            a.verify(h["cache-control"] == ("private, no-store" if path == CARD else "public, max-age=300"), path)
        a.request(path, method="HEAD", media=media, headers=headers)
        inventory[key] = payload
    a.verify(inventory.pop("alias") == inventory["server"], "well-known connection alias")
    for method in ("server/discover", "tools/list", "resources/list", "prompts/list"):
        for auth in [False, True]:
            h, obj = a.rpc(method, modern=True, auth=auth)
            if method != "server/discover":
                a.verify({"accept", "authorization", "x-api-key"} <= {k.strip().lower() for k in h["vary"].split(",")},
                         "per-principal Vary")
                a.verify("no-store" in h["cache-control"], "per-principal cache")
            inventory[method + ("+reader" if auth else "")] = obj
    return json.loads(json.dumps(inventory).replace(a.base, "http://127.0.0.1:PORT"))


def discovery(a):
    snapshot = inventory(a)
    expected = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
    for k in expected:
        if snapshot[k] != expected[k]:
            for field in set(snapshot[k]) | set(expected[k]):
                a.verify(snapshot[k].get(field) == expected[k].get(field),
                         (k, field, str(snapshot[k].get(field))[:800], str(expected[k].get(field))[:800]))
            raise AssertionError(k)
    _, health = a.doc("/health")
    a.verify(health == {"ok": True, "name": "Example Bakery"}, health)
    _, err = a.doc("/no-such-route", status=404)
    a.verify(err["error"] == "not_found", err)
    h, html = a.request("/", media="text/html")
    for rel in ("mcp", "a2a", "ai-catalog", "llms-txt", "alternate"):
        a.verify('rel="' + rel + '"' in h["link"] and 'rel="' + rel + '"' in html, rel)
    h, md = a.request("/", headers={"Accept": "text/markdown"}, media="text/markdown")
    a.verify(a.base + "/mcp" in md and int(h["x-markdown-tokens"]) > 0 and "accept" in h["vary"].lower(), "Markdown")
    a.verify(a.request("/index.md")[1] == md, "explicit Markdown")
    a.request("/", headers={"Accept": "text/html, text/markdown;q=0"}, media="text/html")
    a.request("/", headers={"Accept": "*/*"}, media="text/html")
    for path, media in [("/llms.txt", "text/markdown"), ("/agents.md", "text/markdown"),
                        ("/agents", "text/html"), ("/webmcp.js", "text/javascript")]:
        h, text = a.request(path, media=media, headers=a.user)
        a.request(path, method="HEAD", media=media)
        a.verify("quote_cart" in text and "internal stock" not in text and "Staff only." not in text, path)
        if media == "text/markdown":
            a.verify(int(h["x-markdown-tokens"]) > 0 and a.base + "/mcp" in text, path)
        if path != "/webmcp.js":
            a.verify("Pickup only." in text, path)
        else:
            a.verify("registerTool" in text and "agentGateStart" in text and "/mcp" in text, "WebMCP loader")


def authorization(a):
    wrong = {"Authorization": "Bearer wrong"}
    a.request(CARD, headers=wrong, status=401)
    for path in ["/mcp", "/a2a"]:
        a.rpc("tools/list", path=path, headers=wrong, status=401)
    h, res = a.rpc("tools/list", headers={"X-API-Key": a.secret})
    a.verify([t["name"] for t in res["tools"]] == ["quote_cart", "stock"], "API key")
    for modern in (False, True):
        scoped_entries(a, modern)
    for h in [{"Origin": "https://elsewhere.example"}, {"Origin": "null"}, {"Host": "untrusted.example"}]:
        a.rpc("tools/list", status=403, headers=h)
    origin = {"Origin": "https://reader.example"}
    grant = {**origin, "Access-Control-Request-Method": "POST"}
    head = a.request("/mcp", method="OPTIONS", headers=grant, status=204)[0]
    a.verify(head["access-control-allow-origin"] == origin["Origin"] and
             "access-control-allow-credentials" not in head, "CORS")
    a.request("/mcp", method="OPTIONS", headers={**grant, "Origin": "https://other.example"}, status=403)
    a.rpc("tools/list", headers=origin)


def scoped_entries(a, modern):
    """A successful read must never make that entry visible to the next caller."""
    for method, kind, field, name in [
        ("tools/call", "tool", "name", "stock"),
        ("resources/read", "resource", "uri", "bakery://orders"),
        ("prompts/get", "prompt", "name", "staff"),
    ]:
        arguments = {"day": "Friday"} if kind == "prompt" else {}
        params = {field: name, "arguments": arguments}
        a.rpc(method, params, auth=True, modern=modern)

        # Check the entire error, including any attached data. Schema details
        # would reveal a hidden entry even if its message said "Unknown".
        for target in (name, name + "-missing"):
            expected = {"code": -32602, "message": f"Unknown {kind}: {target}"}
            for supplied in (arguments, {"wrong": True}, []):
                _, err = a.rpc(method, {field: target, "arguments": supplied}, modern=modern, code=-32602)
                a.verify(err == expected, (method, "scope precedes validation", err))


def body_limits(a):
    """The public examples share the Node adapter's inclusive 1 MiB limit in bytes."""
    bound = 1 << 20
    msg = json.dumps({"jsonrpc": "2.0", "method": "tools/list", "id": "café"}, ensure_ascii=False)
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    for chunked in (False, True):
        for length in (bound, bound + 1):
            payload = msg.encode("utf-8").ljust(length)
            body = (payload[i:i + 32768] for i in range(0, length, 32768)) if chunked else payload
            _, result = a.doc("/mcp", method="POST", headers=headers, body=body,
                              media="application/json", status=200 if length == bound else 413)
            if length == bound:
                a.verify(result.get("id") == "café" and [t["name"] for t in result["result"]["tools"]] == ["quote_cart"],
                         ("1 MiB request", chunked))
            else:
                a.verify(result == {"error": "payload_too_large", "message": f"Request body exceeds {bound} bytes"},
                         ("413 response", chunked, result))


def sessions(a):
    for i, version in enumerate(VERSIONS[1:]):
        h, obj = a.rpc("initialize", {"protocolVersion": version}, auth=True)
        sid = h["mcp-session-id"]
        a.verify(obj["protocolVersion"] == version and len(sid) >= 24, version)
        a.rpc("notifications/initialized", session=sid, notify=True, status=202, auth=True)
        a.rpc("ping", session=sid, auth=True)
        a.rpc("ping", session=sid, status=404, code=-32001)
        a.rpc("tools/list", session=sid, headers={"MCP-Protocol-Version": version}, auth=True)
        headers = {**a.user, "Mcp-Session-Id": sid, "Content-Type": "application/json"}
        batch = [{"jsonrpc": "2.0", "method": "ping", "id": 0},
                 {"jsonrpc": "2.0", "method": "notifications/initialized"}]
        _, out = a.doc("/mcp", method="POST", headers=headers, body=json.dumps(batch))
        if i < 2:
            a.verify(out["error"]["code"] == -32600, ("batch disallowed", version))
        else:
            a.verify(out == [{"jsonrpc": "2.0", "id": 0, "result": {}}], "legacy batch")
        if i == 0:
            conn = http.client.HTTPConnection("127.0.0.1", a.port, timeout=5)
            try:
                conn.request("GET", "/mcp", headers={**headers, "Accept": "text/event-stream"})
                res = conn.getresponse()
                a.verify(res.status == 200 and res.readline().startswith(b":"), "session stream opened")
                a.request("/mcp", method="DELETE", headers=headers, status=204)
                a.verify(len(res.read()) < 128, "closed stream")
            finally:
                conn.close()
        else:
            a.request("/mcp", method="DELETE", headers=headers, status=204)
        a.rpc("ping", session=sid, auth=True, status=404, code=-32001)
    h, obj = a.rpc("initialize", {"protocolVersion": "2099-01-01"})
    sid = h["mcp-session-id"]
    a.verify(obj["protocolVersion"] == MCP, "offer current on unknown protocol")
    a.rpc("ping", session=sid)
    a.rpc("ping", session=sid, auth=True, code=-32001, status=404)
    a.request("/mcp", method="DELETE", headers={"Mcp-Session-Id": sid}, status=405)
    a.request("/mcp", status=400)
    a.request("/mcp", headers={"Mcp-Protocol-Version": MCP}, status=405)
    a.request("/mcp", method="DELETE", headers={"Mcp-Protocol-Version": MCP}, status=405)
    a.request("/mcp", method="POST", body="{", status=400)
    a.rpc("tools/list", headers={"Accept": "image/*"}, status=406, code=-32000)
    a.rpc("tools/list", headers={"Mcp-Protocol-Version": "2099-03-01"}, status=400, code=-32022)
    a.rpc("tools/list", headers={"Mcp-Protocol-Version": MCP}, status=400, code=-32602)
    a.rpc("tools/list", {"_meta": META}, status=400, code=-32020)
    a.rpc("tools/list", modern=True, headers={"Mcp-Method": "tools/call"}, status=400, code=-32020)
    a.rpc("tools/call", {"name": "stock"}, modern=True, headers={"Mcp-Name": "quote_cart"}, status=400, code=-32020)
    for method in ["initialize", "ping"]:
        a.rpc(method, modern=True, code=-32601)
    a.rpc("server/discover", code=-32601)


def tools(a):
    for modern in (False, True):
        for invalid in [{}, {"quantity": 0}, {"quantity": 13}, {"quantity": True}, {"quantity": 2.4},
                        {"quantity": "1"}, {"quantity": 1, "sliced": 0}, {"quantity": 1, "unexpected": True},
                        {"quantity": 1, "responseMode": "small"}]:
            a.rpc("tools/call", {"name": "quote_cart", "arguments": invalid}, modern=modern, code=-32602)
        for mode in (None, "full", "compact"):
            params = {"name": "quote_cart", "arguments": {"quantity": 2, "sliced": True}}
            if mode:
                params["arguments"]["responseMode"] = mode
            _, obj = a.rpc("tools/call", params, modern=modern, rpc_id="r")
            expected = {"totalCents": 2000, "currency": "USD", "sliced": True}
            if mode != "compact":
                expected["detail"] = "Pickup only."
                a.verify("$20.00" in obj["content"][0]["text"], "preserve host text")
            else:
                a.verify(json.loads(obj["content"][0]["text"]) == expected, "compact text")
            a.verify(obj["structuredContent"] == expected, ("output", mode))
        a.rpc("tools/list", modern=modern, stream=True)
        _, res = a.rpc("resources/read", {"uri": "bakery://policy"}, modern=modern)
        a.verify(res["contents"][0]["text"] == "Pickup only.", "resource")
        _, res = a.rpc("prompts/get", {"name": "plan", "arguments": {"day": "Friday"}}, modern=modern)
        a.verify(res["messages"][0]["content"]["text"] == "Pickup on Friday", "prompt")
        for invalid in ([], "Friday", 0, False):
            _, err = a.rpc("prompts/get", {"name": "plan", "arguments": invalid},
                           modern=modern, code=-32602)
            # Verify the shape diagnostic, without prescribing SDK-specific wording.
            a.verify("object" in err["message"] and "day" not in err["message"], ("prompt shape", err))
    h, raw = a.request("/mcp", method="POST",
                      headers={"content-type": "application/json", "accept": "application/json,text/event-stream"},
                      body=json.dumps({"jsonrpc": "2.0", "method": "tools/call", "id": 23,
                                       "params": {"_meta": {"progressToken": "basket"}, "name": "quote_cart",
                                                  "arguments": {"quantity": 1}}}), media="text/event-stream")
    frames = [json.loads(line[5:]) for line in raw.splitlines() if line.startswith("data:")]
    a.verify(frames[0]["method"] == "notifications/progress" and frames[0]["params"]["progressToken"] == "basket"
             and frames[-1]["result"]["structuredContent"]["totalCents"] == 1000, "progress")


def agents(a):
    h, msg = a.doc("/a2a", status=405, media="application/json")
    a.verify(h["allow"] == "POST, OPTIONS" and msg["agentCard"] == a.base + AGENT, "A2A pointer")
    a.request("/a2a", method="OPTIONS", status=204)
    for modern in (False, True):
        headers = {"a2a-version": "1.0"} if modern else {}
        message = {"messageId": "a", "role": "ROLE_USER", "parts": [{"text": "pickup"}]} if modern else {
            "kind": "message", "role": "user", "messageId": "a", "parts": [{"kind": "text", "text": "pickup"}]}
        for method, stream in [("SendMessage" if modern else "message/send", False),
                               ("SendStreamingMessage" if modern else "message/stream", True)]:
            _, result = a.rpc(method, {"message": message}, path="/a2a", headers=headers, stream=stream)
            reply = result["message"] if modern else result
            a.verify(reply["role"] == ("ROLE_AGENT" if modern else "agent") and reply["messageId"] and
                     reply["parts"][1]["data"] == {"pickup": True}, "A2A data")
        a.rpc("tasks/get", {"id": "missing"}, path="/a2a", headers=headers, code=-32001)
    a.rpc("message/send", {}, path="/a2a", code=-32602)
    a.rpc("absent", path="/a2a", code=-32601)


if __name__ == "__main__":
    from guide_wire import guide

    parser = argparse.ArgumentParser()
    parser.add_argument("language", choices=PROGRAMS)
    parser.add_argument("--record", action="store_true", help="refresh golden response fixture from TypeScript")
    args = parser.parse_args()
    with serve(args.language) as app:
        if args.record:
            assert app.language == "typescript"
            SNAPSHOT.write_text(json.dumps(inventory(app), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        for suite in [discovery, authorization, sessions, tools, agents, guide, body_limits]:
            suite(app)
        print(f"PASS {app.language} standalone gateway, {app.requests} requests, {app.checks} assertions")

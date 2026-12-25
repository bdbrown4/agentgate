"""Compare the shipped Doctor CLIs using the same bounded loopback fixtures."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from copy import deepcopy
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import threading

common = runpy.run_path(str(Path(__file__).with_name("doctor-conformance.py")))
ROOT = common["ROOT"]
MCP = common["MODERN"]
PROGRAMS = common["PROGRAMS"]
LANGUAGES = ("typescript", *PROGRAMS)
PROFILE = "/.well-known/ucp"
V = "2026-08-25"
SHOP = "dev.ucp.shopping"
PRODUCT = SHOP + ".catalog"
HANDLER = "com.example.sandbox"
REFERENCE = {"ucp": {
    "version": V, "supported_versions": {"2026-04-08": "https://example.test/april"},
    "services": {SHOP: [{"version": V, "transport": "rest", "endpoint": "https://example.test/shop"}]},
    "capabilities": {PRODUCT: [{"version": V, "schema": "https://ucp.dev/schemas/catalog.json"}]},
    "payment_handlers": {HANDLER: [{"version": V, "id": "example", "config": {}}]}
}}


class Peer(common["Peer"]):
    def respond(self, body, media="application/json", status=200, **headers):
        s = self.server
        if self.path == "/" and media == "text/html" and s.advertise:
            body = body.replace("</head>", '<link rel="ucp" href="/.well-known/ucp"></head>')
        if self.path == "/.well-known/ai-catalog.json" and s.entries and self.path not in s.extra:
            body["entries"].extend(s.entries)
        if self.command == "POST" and isinstance(body, dict) and "result" in body:
            data = body["result"]
            if "Mcp-Session-Id" in headers and s.session_override is not None:
                headers["Mcp-Session-Id"] = s.session_override
            if "supportedVersions" in data:
                data["serverInfo"] = {"name": s.identity, "version": "1.2.3"}
                data["instructions"] = "No real inventory changes."
            if "tools" in data:
                data["tools"] = s.tools
        if self.path == "/.well-known/mcp-server-card.json" and self.path not in s.extra:
            body["tools"] = s.tools
        super().respond(body, media, status, **headers)

    def do_GET(self):
        s = self.server
        if self.path == PROFILE or self.path in s.extra:
            s.requests.append((self.command, self.path, "Authorization" in self.headers or "X-Api-Key" in self.headers,
                               self.headers.get("Origin"), self.headers.get("Accept")))
            obj = s.profile if self.path == PROFILE else s.extra[self.path]
            self.respond(*obj[:3], **(obj[3] if len(obj) == 4 else {}))
            return
        super().do_GET()

    do_HEAD = do_GET

    def do_POST(self):
        self.server.posts.append((self.path, self.headers.get("Authorization"), self.headers.get("X-Api-Key")))
        if self.server.redirect:
            self.rfile.read(int(self.headers["Content-Length"]))
            self.respond("", "text/plain", 307, Location=self.server.base + "/never")
            return
        super().do_POST()


@contextmanager
def serve():
    with ThreadingHTTPServer(("127.0.0.1", 0), Peer) as server:
        server.base = "http://127.0.0.1:" + str(server.server_port)
        server.mode, server.events, server.requests, server.posts = "modern", [], [], []
        server.profile, server.advertise = ("", "text/plain", 404), False
        server.entries, server.extra, server.identity = [], {}, "bakery"
        server.tools = [deepcopy(common["TOOL"])]
        server.redirect = False
        server.session_override = None
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


class Runner:
    def __init__(self, language, folder):
        self.language, self.folder = language, folder
        program = os.environ.get("AGENTGATE_DOCTOR_" + language.upper())
        if language == "typescript":
            reference = ROOT / "connect/artifacts/installed/node_modules/@bdbrown4/agentgate/bin/agentgate.js"
            self.command = [shutil.which("node"), program or str(reference)]
        else:
            self.command = [program] if program else PROGRAMS[language]
        assert self.command[0] and Path(self.command[0]).is_file(), self.command
        self.env = {k: v for k, v in os.environ.items() if k.upper() in {
            "SYSTEMROOT", "WINDIR", "USERPROFILE", "HOME", "TMP", "TEMP", "DOTNET_ROOT", "LANG", "PATHEXT"}}
        self.env.update(PATH=str(folder), DOTNET_NOLOGO="1", DOTNET_CLI_TELEMETRY_OPTOUT="1",
                        CALLER="Authorization: Bearer private-test-marker", PYTHONUTF8="1")
        self.runs = 0

    def run(self, *args, status=0, baseline=False):
        cmd = [*self.command]
        if baseline:
            cmd.append("baseline")
        elif self.language == "typescript":
            cmd.append("doctor")
        p = subprocess.run([*cmd, *args, "--json"], cwd=self.folder, env=self.env,
                           capture_output=True, timeout=35)
        self.runs += 1
        assert b"private-" not in p.stdout + p.stderr, (self.language, "unredacted output")
        assert p.returncode == status, (self.language, args[:2], p.returncode, p.stderr[-300:], p.stdout[-700:])
        report = json.loads(p.stdout)
        assert report.get("toolCalls", 0) == 0, report
        return report


def profile_cases(base):
    yield "current", (REFERENCE, "application/json"), "pass"
    yield "missing", ("", "text/plain", 404), "skip"
    yield "html-fallback", ("<html></html>", "text/html"), "skip"
    yield "advertised-missing", ("", "text/plain", 404), "fail"
    yield "wrong-media", (REFERENCE, "text/plain"), "fail"
    yield "malformed", ("{", "application/json"), "fail"
    for label, field, value in (
        ("unknown-revision", "version", "2030-08-01"), ("bad-date", "version", "2026-02-29"),
        ("supported-future", "supported_versions", {V: "https://shop.test/new"}),
        ("supported-insecure", "supported_versions", {"2025-01-01": "http://shop.test/old"}),
        ("empty-declarations", "services", {SHOP: []}),
        ("wrong-namespace", "services", {"local": [{"version": V}]}),
        ("loopback", "services", {SHOP: [{"version": V, "transport": "rest", "endpoint": base + "/shop"}]}),
        ("embedded", "services", {SHOP: [{"version": V, "transport": "embedded"}]}),
        ("bad-service", "services", {SHOP: [{"version": V, "transport": "smtp"}]}),
        ("insecure", "services", {SHOP: [{"version": V, "transport": "mcp", "endpoint": "http://example.test"}]}),
        ("unrelated-schema", "capabilities", {PRODUCT: [{"version": V, "schema": "https://example.test/file"}]}),
        ("missing-schema", "capabilities", {PRODUCT: [{"version": V}]}),
        ("bad-parent", "capabilities", {PRODUCT: [{"version": V, "schema": "https://ucp.dev/c", "extends": []}]}),
        ("handler-id", "payment_handlers", {HANDLER: [{"version": V}]}),
        ("handler-config", "payment_handlers", {HANDLER: [{"version": V, "id": "1", "config": []}]}),
        ("credentials", "payment_handlers", {HANDLER: [{"version": V, "id": "1", "spec": "https://private-test-marker@example.test/"}]}),
    ):
        profile = deepcopy(REFERENCE)
        profile["ucp"][field] = value
        yield label, (profile, "application/json"), {"embedded": "pass", "loopback": "pass", "unknown-revision": "warn"}.get(label, "fail")
    old = deepcopy(REFERENCE)
    old["ucp"].update(version="2026-04-08", supported_versions={}, capabilities={PRODUCT: [{"version": V}]})
    yield "april", (old, "application/json"), "pass"
    key = {"kty": "OKP", "crv": "Ed25519", "x": "public", "kid": "demo"}
    for label, keys in (("public", [key]), ("duplicate", [key, key]), ("private", [dict(key, d="private-test-marker")]),
                        ("ec", [dict(key, kty="EC")]), ("missing-kid", [{"kty": "OKP"}])):
        yield label, (dict(REFERENCE, signing_keys=keys), "application/json"), "pass" if label == "public" else "fail"


def check_ucp(runner, peer):
    for name, peer.profile, expected in profile_cases(peer.base):
        peer.advertise = name == "advertised-missing"
        peer.requests.clear()
        result = runner.run(peer.base, "--front-door", status=int(expected == "fail"))
        checks = [c for c in result["checks"] if c["id"] == "front-door.ucp"]
        assert len(checks) == 1 and checks[0]["status"] == expected, (name, expected, checks)
        assert [r[2] for r in peer.requests if r[1] == PROFILE] == [False]
        if expected == "fail":
            assert checks[0].get("remediation"), name
    assert ("POST", "tools/call") not in peer.events


def check_documents(runner, peer):
    catalog = "/.well-known/ai-catalog.json"
    profile = {"type": "application/json", "url": peer.base + PROFILE}
    peer.entries = [{"type": "text/javascript", "url": peer.base + "/extra.js"}]
    peer.extra = {"/extra.js": ("// independent entry", "text/javascript; charset=utf-8")}
    result = runner.run(peer.base, "--front-door")
    required = {"ai-catalog", "mcp.connection-card", "mcp.tool-card", "llms-txt", "guides.agents",
                "guides.agents-md", "a2a.agent-card"}
    docs = {f["id"].removeprefix("front-door.document.") for f in result["checks"]
            if f["id"].startswith("front-door.document.") and f["status"] == "pass"}
    assert not required - docs, required - docs
    assert sum(r[1] == "/extra.js" for r in peer.requests) == 1
    assert any(c["id"] == "catalog.entry.text-javascript" and c["status"] == "pass" for c in result["checks"])
    for label, url, response, expected in (
        ("media mismatch", "/extra.js", ("Hello", "text/plain"), "catalog.entry.text-javascript"),
        ("missing script", "/extra.js", ("", "text/javascript", 404), "catalog.entry.text-javascript"),
        ("empty catalog", catalog, ({"entries": []}, common["CATALOG_TYPE"]), "catalog.entries"),
        ("empty guide", "/agents", ("<html><script>ok</script></html>", "text/html"), "front-door.document.guides.agents"),
        ("access denied", "/agents", ("<p>Access denied</p>", "text/html"), "front-door.document.guides.agents"),
        ("markdown contains HTML", "/agents.md", ("<!doctype html><body>ok", "text/markdown"), "front-door.document.guides.agents-md"),
        ("plain text", "/llms.txt", ("hello", "text/plain"), "front-door.document.llms-txt"),
        ("name missing", "/.well-known/agent-card.json", ({"skills": []}, "application/a2a-agent-card+json"), "front-door.document.a2a.agent-card"),
        ("empty card", "/card", ({"remotes": []}, common["CARD_TYPE"]), "front-door.document.mcp.connection-card"),
        ("advertised profile", PROFILE, ("", "text/plain", 404), "front-door.ucp"),
    ):
        peer.entries = [profile] if url == PROFILE else peer.entries if url == "/extra.js" else []
        peer.extra = {url: response}
        peer.requests.clear()
        result = runner.run(peer.base, "--front-door", status=1)
        failures = [f["id"] for f in result["checks"] if f["status"] == "fail"]
        assert expected in failures, (label, expected, failures)
        if url == PROFILE:
            assert [r[2] for r in peer.requests if r[1] == PROFILE] == [False]
    peer.extra = {}
    peer.requests.clear()
    runner.run(peer.base, "--disable", "ucp", "--front-door")
    assert not any(r[1] == PROFILE for r in peer.requests)
    assert ("POST", "tools/call") not in peer.events


def check_baseline(runner, peer):
    standard = runner.folder / "standard.json"
    candidate = runner.folder / "candidate.json"
    args = [peer.base, "--profile", "shop-readers"]
    tool = common["fixture_tool"]("sets")
    tool.update(annotations={"readOnlyHint": True, "destructiveHint": False, "custom": "🔎"},
                title='Farmers’ bread <fresh> "today"', description="private-tool-description",
                outputSchema={"type": "object", "properties": {"a": {"type": "number", "minimum": 1.25e-7},
                    "\U0001F35E": {"const": [1.0, 1e-6, -0.0, 3, 1e21, "\u2028", "<&>"]}, "\ue000": {"type": "null"}}})
    peer.tools = [tool]

    def capture(*options, out=candidate, expected=0):
        return runner.run("capture", *args, "--out", str(out), *options, baseline=True, status=expected)

    def compare(*options, against=standard, expected="pass", fields=()):
        status = {"inconclusive": 2, "pass": 0}.get(expected, 1)
        res = runner.run("compare", *args, "--against", str(against), *options, baseline=True, status=status)
        assert res["status"] == expected and res["kind"] == "agentgate-baseline-comparison", res
        assert {v["field"] for v in res["changes"]} == set(fields), res
        return res

    assert capture()["toolCount"] == 1
    assert "private-" not in candidate.read_text("utf-8")
    data = json.loads(candidate.read_text("utf-8"))
    assert data["siteUrl"] == peer.base + "/" and data["endpoint"] == peer.base + "/rpc/custom"
    assert data["auth"] == "anonymous" and data["serverName"] == "bakery"
    assert data["serverVersion"] == "1.2.3" and data["protocolVersion"] == MCP, data
    expected = json.loads(Path(__file__).with_name("baseline-contract.json").read_text("utf-8"))
    expected.update(siteUrl=peer.base + "/", endpoint=peer.base + "/rpc/custom")
    assert dict(data, agentgate=expected["agentgate"]) == expected, data
    standard.write_text(json.dumps(expected), "utf-8")
    compare()
    tool["inputSchema"]["required"].reverse()
    compare()
    tool["annotations"]["readOnlyHint"] = False
    tool["title"] = "Changed"
    diff = compare(expected="review", fields=["annotations.readOnlyHint", "title"])
    assert any(c.get("before") is True and c.get("after") is False for c in diff["changes"])
    peer.identity = "different"
    compare(expected="blocked", fields=["serverName"])
    peer.identity = "bakery"
    saved = candidate.read_bytes()
    assert capture(expected=2)["status"] == "inconclusive"
    assert saved == candidate.read_bytes()
    headers = ["--header-env", "CALLER"]
    peer.posts.clear()
    peer.requests.clear()
    assert capture(*headers, out=runner.folder / "no-pin.json", expected=2)["status"] == "inconclusive"
    assert not peer.posts and not peer.requests
    authenticated = runner.folder / "scoped.json"
    capture(*headers, "--endpoint", data["endpoint"], out=authenticated)
    compare(*headers, against=authenticated)
    assert peer.posts and {p[1] for p in peer.posts} == {"Bearer private-test-marker"}, peer.posts
    assert {r[1] for r in peer.requests if r[2]} <= {"/.well-known/mcp-server-card.json"}
    peer.posts.clear()
    peer.requests.clear()
    compare(against=authenticated, expected="inconclusive")
    for tampered in (dict(data, unknown=True), dict(data, auth="other"), dict(data, tools=data["tools"] * 2),
                     dict(data, siteUrl=peer.base + "/different"), dict(data, endpoint=peer.base + "?access_token=123")):
        standard.write_text(json.dumps(tampered), "utf-8")
        compare(expected="inconclusive")
    assert not peer.posts and not peer.requests
    standard.write_text(json.dumps(dict(data, endpoint=peer.base + "/changed")), "utf-8")
    compare(expected="blocked")
    assert not peer.posts
    peer.redirect = True
    compare(*headers, against=authenticated, expected="blocked")
    assert not any(p[0] == "/never" for p in peer.posts)
    assert ("POST", "tools/call") not in peer.events


def check_transport(runner, peer):
    peer.extra = {"/llms.txt": ("", "text/plain", 302, {"Location": "/info.md"}),
                  "/info.md": ("Read " + peer.base + "/rpc/custom", "text/markdown")}
    peer.requests.clear()
    runner.run(peer.base, "--front-door", "--header", "X-Api-Key: private-test-marker")
    assert any(r[1] == "/info.md" for r in peer.requests)
    assert peer.posts and all(r[2] == "private-test-marker" for r in peer.posts)
    assert not any(r[2] for r in peer.requests if r[1] == PROFILE)
    peer.extra = {}
    # Reject malformed sessions before a notification or list request could
    # propagate the value. An empty header differs from an absent header.
    peer.mode = "legacy"
    for value in ("", "private-invalid session"):
        peer.session_override = value
        peer.events.clear()
        runner.run(peer.base, "--expect-tools", "lookup", status=1)
        assert [method for verb, method in peer.events if verb == "POST"] == ["server/discover", "initialize"], peer.events
    peer.session_override = None
    with serve() as other:
        peer.mode = "foreign"
        peer.foreign = other.base
        peer.posts.clear()
        runner.run(peer.base, "--allow-cross-origin", "--header", "Authorization: Bearer private-test-marker",
                   "--expect-tools", "lookup", status=1)
        assert not other.events and not other.posts
        assert not peer.posts
    assert ("POST", "tools/call") not in peer.events


def check_discovery(runner, peer):
    def status(*args, code=0):
        report = runner.run(peer.base, *args, status=code)
        return {c["id"]: (c["status"], c.get("discoverySource")) for c in report["checks"]}, report["assessments"]

    checks, views = status()
    assert checks["discovery.mcp.endpoint"] == ("warn", "head-metadata"), checks
    assert checks["discovery.guides.agents"] == ("warn", "conventional-fallback")
    assert checks["fetch.mcp.endpoint"][0] == "pass"
    assert views["machineReadable"]["signals"] == ["head-metadata", "http-header", "ai-catalog"]
    assert views["textOnly"]["markdown"] == "skip"
    peer.extra["/agents.md"] = ("- lookup (Read): Prices.\n- deleted: Old tool", "text/markdown")
    checks, _ = status(code=1)
    assert checks["guide.tools-match"][0] == "fail"
    peer.extra["/agents.md"] = ("- lookup (Read): Prices.\n- MCP server: here", "text/markdown")
    checks, _ = status()
    assert checks["guide.tools-match"][0] == "pass"
    peer.extra["/agents.md"] = ("", "text/plain", 404)
    peer.extra["/agents"] = ("<html><li><code>gone()</code></li></html>", "text/html")
    checks, _ = status(code=1)
    assert checks["guide.tools-match"][0] == "fail"
    peer.extra = {
        "/": ("<html><body>No MCP server</body></html>", "text/html"),
        "/.well-known/ai-catalog.json": ("", "text/plain", 404),
        "/.well-known/mcp-server-card.json": ("", "text/plain", 404),
        "/.well-known/mcp/server-card.json": ("", "text/plain", 404),
    }
    peer.posts.clear()
    checks, views = status()
    assert not peer.posts and checks["mcp.handshake"][0] == "skip"
    assert views["connection"]["outcome"] == "no-endpoint"
    checks, views = status("--disable", "mcp")
    assert not peer.posts and views["connection"]["outcome"] == "disabled"
    assert ("POST", "tools/call") not in peer.events


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("language", choices=LANGUAGES)
    parser.add_argument("--only", choices=("ucp", "documents", "baseline", "transport", "discovery"))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="doctor-advanced-") as folder:
        runner = Runner(args.language, Path(folder))
        for section, check in (("ucp", check_ucp), ("documents", check_documents), ("baseline", check_baseline), ("transport", check_transport), ("discovery", check_discovery)):
            if not args.only or args.only == section:
                with serve() as peer:
                    check(runner, peer)
        print("PASS", runner.language, runner.runs, "advanced Doctor checks")


if __name__ == "__main__":
    main()

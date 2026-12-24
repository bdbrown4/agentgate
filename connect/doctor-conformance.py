"""Exercise each native engine with a Node-free PATH and only local, disposable servers."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading

ROOT = Path(__file__).resolve().parents[1]
SUFFIX = ".exe" if os.name == "nt" else ""
RUST = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "sdks/rust/target"))
DOTNET = shutil.which("dotnet")
PROGRAMS = {
    "python": [sys.executable, "-m", "agentgate_connect"],
    "go": [str(ROOT / ("connect/artifacts/agentgate-doctor-go" + SUFFIX))],
    "dotnet": [DOTNET, str(ROOT / "sdks/dotnet/DoctorCli/bin/Release/net10.0/DoctorCli.dll")],
    "rust": [str(RUST / ("debug/agentgate-doctor-rs" + SUFFIX))],
}
MODERN = "2026-07-28"
LEGACY = "2025-11-25"
TOOL = {"name": "lookup", "description": "Read stock", "inputSchema": {"type": "object"}}


class Peer(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, body, media="application/json", status=200, **headers):
        data = (body if isinstance(body, str) else json.dumps(body)).encode()
        self.send_response(status)
        self.send_header("Content-Type", media)
        self.send_header("Content-Length", str(len(data)))
        for key, value in headers.items():
            self.send_header(key, value)
        if self.server.mode == "duplicate-origin" and self.path == "/llms.txt":
            self.send_header("Access-Control-Allow-Origin", "https://unrelated.example")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def do_GET(self):
        base = self.server.base
        mode = self.server.mode
        url = base + "/rpc/custom" if mode != "foreign" else self.server.foreign + "/forbidden"
        self.server.events.append((self.command, self.path))
        self.server.requests.append((self.command, self.path, "Authorization" in self.headers,
                                     self.headers.get("Origin"), self.headers.get("Accept")))
        if self.path == "/":
            if mode == "redirect":
                self.respond("", "text/plain", 302, Location=self.server.foreign + "/forbidden")
                return
            if mode != "static" and "text/markdown" in self.headers.get("Accept", ""):
                tokens = "13" if mode == "bad-tokens" and self.command == "HEAD" else "12"
                pointer = {"no-pointer": "", "hidden": "", "prefix": url + "/server-card",
                           "link-only": "[connect](" + url + ")", "visible-link": "[" + url + "](/guide)"}.get(mode, url)
                self.respond("Loaf " + pointer, "text/markdown", Vary="Accept", **{"X-Markdown-Tokens": tokens})
                return
            direct = mode != "catalog"
            link = '</.well-known/ai-catalog.json>; rel="ai-catalog"'
            html = '<html><head><link rel="ai-catalog" href="/.well-known/ai-catalog.json">'
            if direct:
                link += ', <' + url + '>; rel="mcp"'
                html += '<link rel="mcp" href="' + url + '">'
            html += ('<link rel="alternate" type="text/markdown" href="/index.md">'
                     '<script type="application/ld+json">{"@type":"Product","name":"Loaf",'
                     '"offers":{"@type":"Offer","price":10,"priceCurrency":"USD","availability":"https://schema.org/InStock"}}</script>'
                     '</head><body>Loaf. Before checkout, choose a date. ' + url +
                     '<form toolname="quote" tooldescription="Quote a loaf"><input name="n" toolparamdescription="Count">'
                     '<button type="submit">Quote</button></form></body></html>')
            link += ', </index.md>; rel="alternate"; type="text/markdown"'
            if mode == "bad-head" and self.command == "HEAD":
                link = link.replace("/rpc/custom", "/rpc/other")
            if mode in ("no-pointer", "link-only", "visible-link"):
                html = html.replace("date. " + url, "date.")
            if mode == "hidden":
                html = html.replace("date. " + url, 'date. <div hidden><div>nested</div>' + url +
                                    '</div><span aria-hidden="true">' + url + '</span>')
            if mode == "prefix":
                html = html.replace("date. " + url, "date. " + url + "/server-card")
            if mode == "header-alt":
                html = html.replace('<link rel="alternate" type="text/markdown" href="/index.md">', '')
                link = link.replace('rel="alternate"', 'title="List, menu"; rel="related alternate"')
            if mode == "bad-form":
                html = html.replace('name="n"', 'disabled name="n"')
            if mode == "bad-offer":
                html = html.replace('schema.org/InStock', 'schema.org/Unknown')
            self.respond(html, "text/html", Link=link, Vary="Accept")
        elif self.path == "/.well-known/ai-catalog.json":
            self.respond({"specVersion": "0.9", "entries": [{"identifier": "urn:bakery:mcp",
                          "type": "application/mcp-server-card+json", "url": base + "/card"}]})
        elif self.path in ("/card", "/.well-known/mcp/server-card.json"):
            if mode == "wrong-root" and "Authorization" not in self.headers:
                url = base + "/rpc/wrong"
            self.respond({"remotes": [{"url": url, "type": "streamable-http",
                                      "supportedProtocolVersions": [MODERN, LEGACY]}]})
        elif self.path == "/.well-known/mcp-server-card.json":
            self.respond({"transport": {"type": "streamable-http", "url": url},
                          "tools": [dict(TOOL, name="different")] if mode == "drift" else [TOOL]})
        elif self.path == "/.well-known/agent-card.json":
            self.respond({"name": "Pickup", "skills": [{"id": "plan"}]})
        elif self.path in ("/llms.txt", "/index.md", "/agents.md"):
            if mode == "header-alt" and self.path == "/index.md":
                self.respond("", "text/plain", 404)
                return
            if mode == "bad-alt" and self.path == "/index.md":
                self.respond("<html>Error</html>", "text/html")
                return
            if mode == "no-pointer":
                url = ""
            if mode == "cors-denied" and "Origin" in self.headers:
                self.respond("", status=403)
                return
            self.respond("Loaf " + url, "text/markdown", **{"Access-Control-Allow-Origin": "*"})
        elif self.path == "/agents":
            self.respond("<html>Loaf</html>", "text/html")
        else:
            self.respond("", "text/plain", 404)

    do_HEAD = do_GET

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["content-length"]))
        body = json.loads(raw)
        method = body["method"]
        self.server.events.append(("POST", method))
        if self.path != "/rpc/custom":
            self.respond("", "text/plain", 404)
            return
        if self.server.mode == "denied" or (self.server.mode == "scoped" and
                self.headers.get("Authorization") != "Bearer private-bearer-marker"):
            self.respond({"private": "private-rpc-marker"}, status=401)
            return
        if self.server.mode == "legacy" and method == "server/discover":
            self.respond("", "text/plain", 400)
            return
        if method == "notifications/initialized":
            self.respond("", status=202)
            return
        headers = {}
        if method == "server/discover":
            if self.headers.get("mcp-method") != method or self.headers.get("mcp-protocol-version") != MODERN:
                self.respond({}, status=403)
                return
            result = {"supportedVersions": [MODERN], "capabilities": {"tools": {}}, "resultType": "complete"}
        elif method == "initialize":
            result = {"protocolVersion": LEGACY, "capabilities": {"tools": {}}, "serverInfo": {"name": "demo", "version": "1"}}
            headers["Mcp-Session-Id"] = "private-session-marker"
        elif method == "tools/list":
            if self.server.mode == "legacy" and self.headers.get("mcp-session-id") != "private-session-marker":
                self.respond({}, status=401)
                return
            result = {"tools": [TOOL], "ttlMs": 15, "cacheScope": "private"}
        else:
            self.respond({}, status=403)
            return
        reply = {"id": body["id"], "jsonrpc": "2.0", "result": result}
        if self.server.mode == "sse":
            self.respond(': event\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\r\n\r\ndata: ' +
                         json.dumps(reply) + "\r\n\r\n", "text/event-stream")
        else:
            self.respond(reply, **headers)


@contextmanager
def serve():
    with ThreadingHTTPServer(("127.0.0.1", 0), Peer) as server:
        server.base = "http://127.0.0.1:" + str(server.server_port)
        server.mode, server.events, server.requests = "ok", [], []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


def check(language):
    with TemporaryDirectory(prefix="ag-native-doctor-") as tmp:
        folder = Path(tmp)
        installed = os.environ.get("AGENTGATE_DOCTOR_" + language.upper())
        cli = [installed] if installed else PROGRAMS[language]
        assert cli[0] and Path(cli[0]).is_file(), f"Build {language} Doctor first"
        trace, cases = folder / "trace", folder / "cases.json"
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            "SYSTEMROOT", "WINDIR", "USERPROFILE", "HOME", "TMP", "TEMP", "DOTNET_ROOT", "LANG", "PATHEXT"}}
        env.update(PATH=tmp, DOCTOR_DO_NOT_INHERIT="private-env-marker", DOCTOR_KEY="private-bearer-marker",
                   DOTNET_NOLOGO="1", DOTNET_CLI_TELEMETRY_OPTOUT="1", PYTHONUTF8="1")

        def run(*flags, status=0, usage=False):
            p = subprocess.run([*cli, "--json", *flags], cwd=tmp, env=env, timeout=15, capture_output=True)
            assert b"private-" not in p.stdout + p.stderr, "Unredacted Doctor output"
            assert p.returncode == status, (language, flags[:3], p.returncode, p.stdout[-800:], p.stderr[-300:])
            if usage:
                return {}
            report = json.loads(p.stdout)
            assert report["engine"] == language and report["schemaVersion"] == 1
            assert report["ok"] == (status == 0) and sum(report["summary"].values()) == len(report["checks"])
            return report

        def stdio(mode, *flags, **kwargs):
            trace.write_text("")
            report = run("--stdio", *flags, "--", sys.executable, str(ROOT / "connect/doctor-peer.py"),
                         mode, str(trace), **kwargs)
            methods = trace.read_text().splitlines()
            assert methods.count("tools/call") == report.get("toolCalls", 0)
            return report, methods

        for mode in ("modern", "legacy", "legacy-version", "conversation", "conflict", "compact"):
            result, methods = stdio(mode, "--expect-tools", "lookup,second")
            assert result["tools"]["listed"] == ["lookup", "second"] and result["toolCalls"] == 0
            assert methods.count("tools/list") == 2
            if mode == "legacy-version":
                assert methods[:3] == ["server/discover", "initialize", "notifications/initialized"]
            if mode in ("conflict", "compact"):
                check_id = "mcp.annotations" if mode == "conflict" else "mcp.compact-guidance"
                assert any(c["id"] == check_id and c["status"] == "warn" for c in result["checks"])
        _, methods = stdio("legacy", "--legacy")
        assert methods[0] == "initialize"
        for mode in ("duplicate", "loop", "bad-hint", "bad-schema"):
            stdio(mode, status=1)
        for mode in ("unsupported", "mixed-revisions", "invalid-revisions"):
            _, methods = stdio(mode, status=1)
            assert methods == ["server/discover"]
        stdio("modern", "--expect-tools", "missing", status=1)
        stdio("stall", "--timeout", "300", "--legacy", status=2)
        valid = {"tool": "lookup", "arguments": {"id": "private-case-marker"},
                 "expect": {"textIncludes": "private-result-marker", "structuredContent": {"ok": True, "rows": [1, 2]}}}
        flags = ["--cases", str(cases), "--allow-tools", "lookup"]
        cases.write_text(json.dumps({"cases": [valid]}))
        _, methods = stdio("modern", "--cases", str(cases), status=2, usage=True)
        assert not methods
        _, methods = stdio("modern", *flags, status=0)
        assert methods.count("tools/call") == 1
        for repeated in [flags[:2], flags[2:], ["--json"]]:
            _, methods = stdio("modern", *flags, *repeated, status=2, usage=True)
            assert not methods, "Duplicate options must be rejected before launch"
        cases.write_text(json.dumps({"cases": [dict(valid, arguments={"id": 1.0})]}))
        _, methods = stdio("integer", *flags)
        assert methods.count("tools/call") == 1
        cases.write_text(json.dumps({"cases": [valid, valid]}))
        for part in ("text", "image", "audio", "resource_link", "resource", "unknown"):
            _, methods = stdio("malformed-" + part, *flags, status=1)
            assert methods.count("tools/call") == 1, "A malformed content block must stop the batch"
        _, methods = stdio("mixed", *flags)
        assert methods.count("tools/call") == 2
        cases.write_text(json.dumps({"cases": [dict(valid, expect={"textIncludes": "private-result-marker"})]}))
        stdio("array-result", *flags)
        stdio("array-result", "--legacy", *flags, status=1)
        cases.write_text(json.dumps({"cases": [valid, dict(valid, arguments={"id": 7})]}))
        _, methods = stdio("modern", *flags, status=1)
        assert "tools/call" not in methods
        cases.write_text(json.dumps({"cases": [dict(valid, expect={"textIncludes": "mismatch"}), valid]}))
        _, methods = stdio("modern", *flags, status=1)
        assert methods.count("tools/call") == 1
        for invalid in ('{"cases":[],"cases":[' + json.dumps(valid) + ']}',
                        json.dumps({"cases": [dict(valid, arguments={"id": 2**55})]})):
            cases.write_text(invalid)
            _, methods = stdio("modern", *flags, status=2, usage=True)
            assert not methods

        with serve() as peer, serve() as other:
            peer.foreign = other.base
            # A credentialed check on plain HTTP must use a literal loopback address.
            run(peer.base.replace("127.0.0.1", "localhost"), "--bearer-env", "DOCTOR_KEY", status=2, usage=True)
            run(peer.base, "--origin", "https://reader.example/app", status=2, usage=True)
            run(peer.base + "?private-key", status=2, usage=True)
            assert not peer.events
            for mode in ("modern", "legacy", "sse", "catalog"):
                peer.mode = mode
                flags = ["--domain-root", "--expect-tools", "lookup"]
                if mode != "catalog":
                    flags += ["--front-door", "--storefront"]
                result = run(peer.base, *flags)
                for name in ("machineReadable", "textOnly", "connection"):
                    assert result["assessments"][name]["status"] == "pass", (mode, name)
                assert result["tools"]["listed"] == ["lookup"] and result["toolCalls"] == 0
                if mode != "catalog":
                    for cid in ("front-door.links", "front-door.markdown", "domain-root.mcp", "storefront.catalog",
                                "storefront.webmcp", "storefront.offers", "storefront.text", "storefront.markdown"):
                        assert any(c["id"] == cid and c["status"] == "pass" for c in result["checks"]), (mode, cid)
            for mode in ("static", "bad-form", "bad-offer", "scoped"):
                peer.mode, peer.requests = mode, []
                result = run(peer.base, "--storefront", "--domain-root", "--bearer-env", "DOCTOR_KEY")
                assert not any(t[1] == "/index.md" and t[2] for t in peer.requests)
                assert any(t[1] == "/card" and not t[2] for t in peer.requests), "Domain-root reads must be anonymous"
                assert all(t[4] != "text/markdown" for t in peer.requests if t[1] == "/")
                if mode in ("bad-form", "bad-offer"):
                    cid = "storefront.webmcp" if mode == "bad-form" else "storefront.offers"
                    assert any(c["id"] == cid and c["status"] == "warn" for c in result["checks"])
            for mode in ("no-pointer", "prefix", "link-only", "hidden", "visible-link"):
                peer.mode = mode
                result = run(peer.base, "--front-door")
                assessment = result["assessments"]["textOnly"]
                assert assessment["status"] == ("pass" if mode == "visible-link" else "warn"), (mode, assessment)
                assert result["assessments"]["connection"]["status"] == "pass"
            peer.mode, peer.requests = "header-alt", []
            result = run(peer.base, "--storefront", "--bearer-env", "DOCTOR_KEY", status=1)
            assert any(c["id"] == "storefront.markdown" and c["status"] == "fail" for c in result["checks"])
            assert any(t[1] == "/index.md" and not t[2] for t in peer.requests)
            peer.mode = "duplicate-origin"
            result = run(peer.base, "--origin", "https://reader.example", status=1)
            assert any(c["id"] == "origin.llms-txt" and c["status"] == "fail" for c in result["checks"])
            peer.mode, peer.requests = "cors-denied", []
            run(peer.base, "--origin", "https://READER.example:443/", "--bearer-env", "DOCTOR_KEY", status=1)
            assert any(t[3] == "https://reader.example" for t in peer.requests)
            assert not any(t[2] and t[3] for t in peer.requests), "Origin probes must be anonymous"
            assert any(t[1] == "/llms.txt" and not t[2] and not t[3] for t in peer.requests)
            for mode, option in (("bad-head", "--front-door"), ("bad-tokens", "--front-door"),
                                 ("bad-alt", "--storefront"), ("wrong-root", "--domain-root")):
                peer.mode = mode
                run(peer.base, option, "--bearer-env", "DOCTOR_KEY", status=1)
            for mode in ("denied", "drift", "redirect"):
                peer.mode = mode
                run(peer.base, "--bearer-env", "DOCTOR_KEY", status=1)
            peer.mode, peer.requests = "foreign", []
            result = run(peer.base, "--bearer-env", "DOCTOR_KEY")
            assert result["assessments"]["connection"]["outcome"] == "off-origin"
            result = run(peer.base, "--registry", "example.test/local", status=1)
            assert any(c["id"] == "registry.mcp" and c["status"] == "fail" for c in result["checks"])
            assert not other.events and ("POST", "tools/call") not in peer.events
        print("PASS", language, "independent Doctor, HTTP + stdio, discovery, two revisions, SSE, auth, redaction, cases")


if __name__ == "__main__":
    for name in sys.argv[1:] or PROGRAMS:
        check(name)

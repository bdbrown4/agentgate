"""Exercise each engine against disposable peers. PATH stays empty even for the explicit npm reference run."""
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
CATALOG_TYPE = "application/ai-catalog+json"
CARD_TYPE = "application/mcp-server-card+json"
TOOL = {"name": "lookup", "description": "Read stock", "inputSchema": {"type": "object"}}


def fixture_tool(mode, card=False):
    """The order of schema sets is immaterial. Literal and positional arrays retain it."""
    schema = {"type": "object"}
    keys = ["id", "flavor"] if card else ["flavor", "id"]
    values = [4.0, 2, 1] if card else [1, 2, 4]
    parts = [{"required": [key]} for key in keys]
    if mode == "numeric-card":
        schema["maxProperties"] = 4.0 if card else 4
    if mode == "sets":
        schema.update(required=keys, anyOf=parts, properties={
            "id": {"enum": values}, "flavor": {"enum": [{"name": key} for key in keys]},
            "required": {"type": ["number", "null"] if card else ["null", "number"]}},
            dependentRequired={"id": keys})
    if mode == "tuple":
        schema["properties"] = {"id": {"type": "array", "prefixItems": parts}}
    if mode == "literal":
        schema["const"] = {"required": keys}
    if mode == "enum-array":
        schema["properties"] = {"id": {"enum": [values]}}
    if mode == "nested-bad":
        schema["properties"] = {"id": {"type": "nonsense"}}
    return dict(TOOL, inputSchema=schema, description="Other wording" if card and mode == "numeric-card" else TOOL["description"])


class Peer(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, body, media="application/json", status=200, **headers):
        data = (body if isinstance(body, str) else json.dumps(body)).encode()
        self.send_response(status)
        self.send_header("Content-Type", media)
        self.send_header("Content-Length", str(len(data)))
        # HTTP/1.0 closes implicitly, without a Connection header.
        self.close_connection = True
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
        if mode.startswith("conventional-"):
            if self.path in ("/", "/shop/"):
                self.respond("<html><body>Bakery</body></html>", "text/html")
            elif self.path == "/shop/mcp" and mode == "conventional-nested-denied":
                self.respond("", "text/plain", 405, Allow="OPTIONS")
            elif self.path == "/mcp":
                if mode == "conventional-nested-denied":
                    self.respond("", "text/plain", 405, Allow="POST")
                elif mode == "conventional-other":
                    self.respond("", "text/plain", 405, Allow="OPTIONS, XPOST")
                elif mode == "conventional-no-allow":
                    self.respond("", "text/plain", 405)
                else:
                    self.respond("", "text/plain", int(mode[-3:]), Allow="OPTIONS, POST")
            else:
                self.respond("", "text/plain", 404)
            return
        if self.path == "/":
            if mode == "redirect-loop":
                self.respond("", "text/plain", 302, Location="/")
                return
            if mode == "raw-home":
                self.respond("Bakery", "text/plain")
                return
            if mode == "redirect":
                self.respond("", "text/plain", 302, Location=self.server.foreign + "/forbidden")
                return
            if mode != "static" and "text/markdown" in self.headers.get("Accept", ""):
                tokens = "13" if mode == "bad-tokens" and self.command == "HEAD" else "12"
                if mode == "empty-comment":
                    self.respond("<!-- " + url + " -->", "text/markdown", Vary="Accept")
                    return
                pointer = {"no-pointer": "", "hidden": "", "comment": "<!-- " + url + " -->", "prefix": url + "/server-card",
                           "link-only": "[connect](" + url + ")", "visible-link": "[" + url + "](/guide)"}.get(mode, url)
                if mode=="bad-estimate":
                    tokens = "9007199254740992"
                if mode=="no-estimate":
                    self.respond("Loaf " + pointer, "text/markdown", Vary="Accept")
                    return
                if mode=="html-as-md":
                    self.respond("<html><body>Loaf</body></html>", "text/markdown", Vary="Accept")
                    return
                vary = "User-Agent" if mode=="wrong-vary-md" else "*" if mode=="wild-vary" else "Accept"
                self.respond("Loaf " + pointer, "text/markdown", Vary=vary, **{"X-Markdown-Tokens": tokens})
                return
            direct = mode not in ("catalog", "other-media", "two-cards")
            link = f'</.well-known/ai-catalog.json>; rel="ai-catalog"; type="{CATALOG_TYPE}"'
            html = f'<html><head><link rel="ai-catalog" type="{CATALOG_TYPE}" href="/.well-known/ai-catalog.json">'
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
            if mode in ("no-pointer", "link-only", "visible-link", "comment"):
                html = html.replace("date. " + url, "date.")
            if mode == "wrong-guide":
                html = html.replace("</body>", '<a href="/agents">Guide</a></body>')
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
            if mode in ("ready", "checkout-early"):
                html = html.replace("choose a date.", "confirm your pickup date.")
            if mode=="checkout-late":
                html = html.replace("choose a date.", "x " * 130 + "choose a pickup date.")
            if mode=="missing-alt":
                html=html.replace('<link rel="alternate" type="text/markdown" href="/index.md">', '')
                link=link.split(', </index.md>')[0]
            if mode=="multiple-alt":
                html=html.replace('</head>', '<link rel="alternate" type="text/markdown" href="/other.md"></head>')
                link+=', </other.md>; rel="alternate"; type="text/markdown"'
            if mode=="partial-get" and self.command=="GET":
                link=link.replace("/index.md","/old.md")
            if mode=="partial-head" and self.command=="HEAD":
                link=link.replace("/.well-known/ai-catalog.json","/old.json")
            if mode=="wrong-type":
                link=link.replace('type="'+CATALOG_TYPE+'"','type="application/json"')
                html=html.replace('type="'+CATALOG_TYPE+'"','type="application/json"')
            if mode=="link-service":
                html = html.replace('</head>', '<link rel="service-doc" href="/agents" type="text/html"></head>')
                link+=', </agents>; rel="service-doc"; type="text/html"'
            vary = "User-Agent" if mode=="wrong-vary-html" else "*" if mode=="wild-vary" else "Accept"
            self.respond(html, "text/html", 404 if mode=="html-404" else 200, Link=link, Vary=vary)
        elif self.path == "/.well-known/ai-catalog.json":
            entries = [{"identifier": "urn:bakery:mcp", "type": "application/mcp-server-card+json", "url": base + "/card"}]
            if mode == "other-media":
                entries.insert(0, {"identifier": "urn:bakery:webmcp", "type": "application/vnd.example.webmcp+json",
                                   "url": base + "/unrelated"})
            if mode == "two-cards":
                entries.insert(0, {"identifier": "urn:bakery:local", "type": CARD_TYPE,
                                   "data": {"name": "local", "packages": [{"identifier": "local-only"}]}})
            self.respond({"specVersion": "0.9", "entries": None if mode == "null-entries" else entries}, CATALOG_TYPE)
        elif self.path == "/unrelated":
            self.respond({}, "application/vnd.example.webmcp+json")
        elif self.path == "/rpc/custom":
            self.respond("", "text/plain", 405, Allow="POST")
        elif self.path in ("/card", "/.well-known/mcp/server-card.json"):
            if mode == "wrong-root" and "Authorization" not in self.headers:
                url = base + "/rpc/wrong"
            versions = {"mixed-card": [MODERN, None], "scalar-card": MODERN}.get(mode, [MODERN, LEGACY])
            remotes = [{"url": url, "type": "streamable-http", "supportedProtocolVersions": versions}]
            if mode == "multi-remote":
                remotes.insert(0, {"url": base + "/rpc/other", "type": "streamable-http",
                                   "supportedProtocolVersions": [LEGACY]})
            self.respond({"remotes": remotes}, CARD_TYPE)
        elif self.path == "/.well-known/mcp-server-card.json":
            tool = fixture_tool(mode, card=True)
            self.respond({"transport": {"type": "streamable-http", "url": url},
                          "tools": [dict(TOOL, name="different")] if mode == "drift" else [tool]}, CARD_TYPE)
        elif self.path == "/.well-known/agent-card.json":
            self.respond({"name": "Pickup", "skills": [{"id": "plan"}]}, "application/a2a-agent-card+json")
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
            if mode == "wrong-guide":
                self.respond({"error": "This is not an HTML guide"})
            else:
                self.respond("<html>Loaf</html>", "text/html")
        else:
            self.respond("", "text/plain", 404)

    do_HEAD = do_GET

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["content-length"]))
        body = json.loads(raw)
        method = body["method"]
        self.server.events.append(("POST", method))
        if self.path != ("/mcp" if self.server.mode.startswith("conventional-") else "/rpc/custom"):
            self.respond("", "text/plain", 404)
            return
        if self.server.mode == "denied" or (self.server.mode == "scoped" and
                self.headers.get("Authorization") != "Bearer private-bearer-marker"):
            self.respond({"private": "private-rpc-marker"}, status=401)
            return
        legacy = self.server.mode in ("legacy", "legacy-stream")
        if legacy and method == "server/discover":
            self.respond("", "text/plain", 400)
            return
        if legacy and method in ("notifications/initialized", "tools/list"):
            if self.headers.get("mcp-session-id") != "private-session-marker" or self.headers.get("mcp-protocol-version") != LEGACY:
                self.respond({}, status=400)
                return
        if method == "notifications/initialized":
            self.respond("", status=202 if "id" not in body else 400)
            return
        headers = {}
        if method == "server/discover":
            if self.headers.get("mcp-method") != method or self.headers.get("mcp-protocol-version") != MODERN:
                self.respond({}, status=403)
                return
            result = {"supportedVersions": [MODERN], "capabilities": {"tools": {}}, "resultType": "complete"}
            if self.server.mode == "server-info":
                result["serverInfo"] = {"name": "Mentor Shop", "version": "2.1.0"}
            if self.server.mode == "server-meta":
                result["_meta"] = {"io.modelcontextprotocol/serverInfo": {"name": "Mentor Shop", "version": "2.1.0"}}
            if self.server.mode == "mixed-success":
                result["supportedVersions"].append(None)
            if self.server.mode == "no-tools":
                result["capabilities"] = {"resources": {}}
        elif method == "initialize":
            result = {"protocolVersion": LEGACY, "capabilities": {"tools": {}}, "serverInfo": {"name": "demo", "version": "1"}}
            headers["Mcp-Session-Id"] = "private-session-marker"
        elif method == "tools/list":
            tool = fixture_tool(self.server.mode)
            result = {"tools": [tool], "ttlMs": 15.0, "cacheScope": "private"}
        else:
            self.respond({}, status=403)
            return
        reply = {"id": body["id"], "jsonrpc": "2.0", "result": result}
        if self.server.mode == "sse" or (self.server.mode == "legacy-stream" and method == "tools/list"):
            self.respond(': event\r\n\r\nid: 0\r\ndata: \r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\r\n\r\ndata: ' +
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
        reference = language == "typescript"
        if reference:
            path = ROOT / "connect/artifacts/installed/node_modules/@bdbrown4/agentgate/bin/agentgate.js"
            cli = [shutil.which("node"), str(Path(installed) if installed else path), "doctor"]
        else:
            cli = [installed] if installed else PROGRAMS[language]
        assert cli[0] and Path(cli[0]).is_file(), f"Build {language} Doctor first"
        trace, cases = folder / "trace", folder / "cases.json"
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            "SYSTEMROOT", "WINDIR", "USERPROFILE", "HOME", "TMP", "TEMP", "DOTNET_ROOT", "LANG", "PATHEXT"}}
        env.update(PATH=tmp, DOCTOR_DO_NOT_INHERIT="private-env-marker", DOCTOR_KEY="private-bearer-marker",
                   DOTNET_NOLOGO="1", DOTNET_CLI_TELEMETRY_OPTOUT="1", PYTHONUTF8="1")

        def run(*flags, status=0, usage=False):
            args = [flags[0], "--json", *flags[1:]] if reference else ["--json", *flags]
            p = subprocess.run([*cli, *args], cwd=tmp, env=env, timeout=15, capture_output=True)
            assert b"private-" not in p.stdout + p.stderr, "Unredacted Doctor output"
            assert p.returncode == status, (language, flags[:3], p.returncode, p.stdout[-800:], p.stderr[-300:])
            if usage:
                return {}
            report = json.loads(p.stdout)
            assert report["schemaVersion"] == 1
            if reference:
                assert report["tool"] == "agentgate-doctor"
            else:
                assert report["engine"] == language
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
        for mode in ("duplicate", "loop", "bad-hint", "bad-schema", "modern-request", "long-request", "bad-params"):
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
        cases.write_text(json.dumps({"cases": [valid, dict(valid, tool="second")]}))
        for repeated in [flags[:2], flags[2:], ["--allow-tools", "second"], ["--json"],
                         ["--expect-tools", "lookup", "--expect-tools", "second"],
                         ["--disable", "a2a", "--disable", "ucp"]]:
            _, methods = stdio("modern", *flags, *repeated, status=2, usage=True)
            assert not methods, "Duplicate options must be rejected before launch"
        _, methods = stdio("two-tools", *flags[:2], "--allow-tools", "lookup,second")
        assert methods.count("tools/call") == 2
        for option in ("--expect-tools", "--allow-tools", "--bearer-env"):
            _, methods = stdio("modern", option, "", status=2, usage=True)
            assert not methods, "Empty values must be rejected before launch"
        cases.write_text(json.dumps({"cases": [valid]}))
        for mode in ("mixed-success", "null-info", "fractional-length"):
            _, methods = stdio(mode, *flags, status=1)
            assert "tools/call" not in methods
        _, methods = stdio("integral-values", *flags)
        assert methods.count("tools/call") == 1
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
            if reference:
                # The npm CLI has additional media and evidence checks, and
                # different credential options. Compare the common wire contract.
                for mode in ("modern", "legacy", "legacy-stream", "sse", "catalog", "other-media", "two-cards", "multi-remote",
                             "numeric-card", "sets", "tuple", "literal", "enum-array", "nested-bad", "mixed-card",
                             "scalar-card", "wrong-guide", "mixed-success", "null-entries", "drift", "comment",
                             "empty-comment", "no-tools"):
                    peer.mode, peer.events = mode, []
                    fails = mode in ("tuple", "literal", "enum-array", "nested-bad", "mixed-card", "scalar-card",
                                     "wrong-guide", "mixed-success", "null-entries", "drift", "empty-comment")
                    flags = ["--front-door"] if mode in ("comment", "empty-comment") else []
                    if mode != "no-tools":
                        flags += ["--expect-tools", "lookup"]
                    result = run(peer.base, "--disable", "ucp", *flags, status=int(fails))
                    posts = [m for verb, m in peer.events if verb == "POST"]
                    assert result["toolCalls"] == 0 and "tools/call" not in posts
                    if mode == "two-cards":
                        assert result["assessments"]["machineReadable"]["status"] == "pass"
                    if mode == "nested-bad":
                        assert result["assessments"]["connection"]["outcome"] == "listing-failed"
                    if mode == "no-tools":
                        assert result["assessments"]["connection"]["outcome"] == "no-tools"
                        assert posts == ["server/discover"]
                        run(peer.base, "--expect-tools", "lookup", status=1)
                        assert ("POST", "tools/list") not in peer.events
                    elif mode == "mixed-success":
                        assert posts == ["server/discover"]
                    elif mode == "comment":
                        assert result["assessments"]["textOnly"]["status"] == "warn"
                    elif mode.startswith("legacy"):
                        assert posts == ["server/discover", "initialize", "notifications/initialized", "tools/list"]
                print("PASS npm reference Doctor, local stdio and HTTP parity")
                return
            # A credentialed check on plain HTTP must use a literal loopback address.
            run(peer.base.replace("127.0.0.1", "localhost"), "--bearer-env", "DOCTOR_KEY", status=2, usage=True)
            run(peer.base, "--origin", "https://reader.example/app", status=2, usage=True)
            run(peer.base + "?private-key", status=2, usage=True)
            assert not peer.events
            for mode in ("modern", "legacy", "sse", "legacy-stream", "catalog", "other-media", "two-cards", "multi-remote", "numeric-card", "sets"):
                peer.mode, peer.events = mode, []
                flags = ["--domain-root", "--expect-tools", "lookup"]
                if mode not in ("catalog", "other-media", "two-cards"):
                    flags += ["--front-door", "--storefront"]
                result = run(peer.base, *flags)
                # Validate the declared media type once. It must never be selected as a connection card.
                assert peer.events.count(("GET", "/unrelated")) == int(mode == "other-media")
                assert not any(method == "POST" and path == "/unrelated" for method, path in peer.events)
                if mode.startswith("legacy"):
                    assert [m for verb, m in peer.events if verb == "POST"] == [
                        "server/discover", "initialize", "notifications/initialized", "tools/list"]
                for name in ("machineReadable", "textOnly", "connection"):
                    assert result["assessments"][name]["status"] == "pass", (mode, name)
                assert result["tools"]["listed"] == ["lookup"] and result["toolCalls"] == 0
                if mode not in ("catalog", "other-media", "two-cards"):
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
            for mode in ("no-pointer", "prefix", "link-only", "hidden", "comment", "visible-link"):
                peer.mode = mode
                result = run(peer.base, "--front-door")
                assessment = result["assessments"]["textOnly"]
                assert assessment["status"] == ("pass" if mode == "visible-link" else "warn"), (mode, assessment)
                assert result["assessments"]["connection"]["status"] == "pass"
            for expected in (False, True):
                peer.mode, peer.events = "no-tools", []
                result = run(peer.base, *(["--expect-tools", "lookup"] if expected else []), status=int(expected))
                connection = result["assessments"]["connection"]
                assert connection["outcome"] == "no-tools" and connection["status"] == ("fail" if expected else "skip")
                assert ("POST", "tools/list") not in peer.events
            for mode in ("mixed-card", "scalar-card", "wrong-guide", "mixed-success", "null-entries",
                         "tuple", "literal", "enum-array", "nested-bad"):
                peer.mode, peer.events = mode, []
                result = run(peer.base, status=1)
                if mode == "nested-bad":
                    assert result["assessments"]["connection"]["outcome"] == "listing-failed"
                if mode == "mixed-success":
                    assert [m for verb, m in peer.events if verb == "POST"] == ["server/discover"]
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
            for mode, option in (("bad-head", "--front-door"), ("bad-tokens", "--front-door"), ("empty-comment", "--front-door"),
                                 ("bad-alt", "--storefront"), ("wrong-root", "--domain-root")):
                peer.mode = mode
                run(peer.base, option, "--bearer-env", "DOCTOR_KEY", status=1)
            for mode in ("denied", "drift"):
                peer.mode = mode
                run(peer.base, "--bearer-env", "DOCTOR_KEY", status=1)
            peer.mode = "redirect"
            redirected = run(peer.base, "--bearer-env", "DOCTOR_KEY", status=2)
            assert redirected["incomplete"] and any(c["id"] == "network.origin-bound" for c in redirected["checks"])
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

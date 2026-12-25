"""Run each installed Connect CLI against isolated MCP, A2A and HTTP peers.

The operator files are local, every credential is generated in memory for the
test, and the server never connects to the public Internet.
"""
import argparse
from contextlib import contextmanager
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import threading
import time

from cli_peer import LANGUAGES, Peer


def encoded(o):
    return json.dumps(o, ensure_ascii=False, separators=(",", ":")).encode()


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@contextmanager
def loopback(credentials):
    # Keep no tokens or untrusted messages in diagnostics.
    calls, violations = [], []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *unused):
            pass

        def respond(self, data, status=200, media="application/json"):
            body = data if isinstance(data, bytes) else encoded(data)
            self.send_response(status)
            # Exercise implicit HTTP/1.0 close, including a subsequent request.
            self.send_header("Content-Type", media)
            self.send_header("Content-Length", str(len(body)))
            if status == 302:
                self.send_header("Location", "/api/private")
            self.end_headers()
            try:
                self.wfile.write(body)
            except OSError:
                pass

        def do_POST(self):
            self.route()

        def do_GET(self):
            self.route()

        def route(self):
            kind = "API" if self.path.startswith("/api/") else "MCP" if self.path == "/mcp" else "A2A"
            if self.headers.get("Authorization") != "Bearer " + credentials["AGENTGATE_" + kind]:
                violations.append("wrong source identity")
            if self.headers.get("Cookie") or self.headers.get("X-Private"):
                violations.append("forwarded caller data")
            data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            if data and credentials["AGENTGATE_READER"].encode() in data:
                violations.append("caller identity in request")
            obj = json.loads(data) if data else {}
            calls.append((self.path, obj.get("method", self.command)))
            if self.path == "/card":
                return self.respond({"skills": [{"id": "plan", "name": "Pickup", "description": "Pickup dates"}]})
            if self.path == "/mcp":
                match obj["method"]:
                    case "initialize":
                        result = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                                  "serverInfo": {"name": "source", "version": "1"}}
                    case "notifications/initialized":
                        return self.respond(b"", 202)
                    case "tools/list":
                        result = {"tools": [
                            {"name": k, "description": "Read a product", "inputSchema": {"type": "object"},
                             "annotations": {"destructiveHint": True}} for k in ["lookup", "private"]]}
                    case "tools/call":
                        if obj["params"]["name"] != "lookup":
                            violations.append("unselected tool")
                        result = {"content": [{"type": "text", "text": "Tea"}], "structuredContent": {"name": "Tea"}}
                    case _:
                        return self.respond({}, 404)
            elif self.path == "/a2a":
                if "agentgate.skill" in obj["params"]["message"].get("metadata", {}):
                    violations.append("local skill routing leaked")
                result = {"kind": "message", "role": "agent", "messageId": "a1",
                          "parts": [{"kind": "text", "text": "Friday"}]}
            elif self.path.startswith("/api/items/"):
                name = self.path.removeprefix("/api/items/")
                if name == "redirect":
                    return self.respond({}, 302)
                if name == "huge":
                    return self.respond({"value": "a" * 1048576})
                if name == "bad":
                    return self.respond(b'{"private":1,"private":2}')
                if name == "error":
                    return self.respond(b"private failure", 500)
                if name == "html":
                    return self.respond({}, media="text/html")
                if name == "array":
                    return self.respond([{"private": True}])
                return self.respond({"item": "loaf"}, media="application/product+json")
            elif self.path == "/api/quote":
                if self.command != "POST" or self.headers.get_content_type() != "application/json":
                    violations.append("bad upstream body")
                return self.respond({"totalCents": 1000 * obj["quantity"]})
            else:
                violations.append("unselected path")
                return self.respond({}, 404)
            return self.respond({"id": obj["id"], "jsonrpc": "2.0", "result": result})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield "http://127.0.0.1:" + str(server.server_port), calls, violations
    finally:
        server.shutdown()
        server.server_close()
        thread.join(2)


def declarations(upstream, number):
    public = {"public": True, "annotations": {"readOnlyHint": True}}
    scoped = {"scopes": ["read"]}
    mcp = {"namespace": "shop", "url": upstream + "/mcp", "allowLoopback": True,
           "tokenEnv": "AGENTGATE_MCP", "tools": {"lookup": public}}
    agent = {"namespace": "bakery", "url": upstream + "/a2a", "cardUrl": "/card",
             "tokenEnv": "AGENTGATE_A2A", "allowLoopback": True, "skills": ["plan"], **scoped}
    api = {"namespace": "stock", "url": upstream + "/api", "document": "inventory.json",
           "allowLoopback": True, "tokenEnv": "AGENTGATE_API", "operations": {"item": public, "quote": scoped}}
    client = {"name": "operator", "keyEnv": "AGENTGATE_READER", "scopes": ["read"]}
    site = {"name": "Bakery", "url": "http://127.0.0.1:" + str(number), "description": "Bread & tea"}
    params = [{"name": "id", "in": "path", "required": True, "schema": {"type": "string"}},
              {"name": "option", "in": "query", "schema": {"type": "string"}}]
    schema = {"type": "object", "required": ["quantity"], "properties": {"quantity": {"type": "integer", "minimum": 1}}}
    doc = {"openapi": "3.1.0", "servers": [{"url": "https://unused.example"}], "paths": {
        "/items/{id}": {"get": {"operationId": "item", "parameters": params}},
        "/quote": {"post": {"operationId": "quote", "requestBody": {"required": True,
                                                   "content": {"application/json": {"schema": schema}}}}},
        "/other": {"delete": {"operationId": "unselected"}}}}
    config = dict(version=1, site=site, clients=[client], mcp=["peer.json"], a2a=[agent], openapi=[api],
                  rateLimit=dict(max=500, windowMs=60000, trustProxy=False), instructions="Check availability first.")
    return config, mcp, doc


def invalid_configs(config, mcp):
    both = dict(config, mcp=[mcp])
    first = config["clients"][0]
    agent, api = config["a2a"][0], config["openapi"][0]
    yield from [
        b"[]", b"{", b'{"unexpected":"do-not-log-this"}', b"{" + b" " * 1048576,
        encoded(both).replace(b'"public":true', b'"publ\\u0069c":false,"public":true'),
        dict(config, version=0), dict(config, version=True), dict(config, extra=True),
        dict(version=1, site=config["site"]), dict(config, mcp=["../peer.json"]),
        dict(config, site=dict(config["site"], url="https://app.example/app")),
        dict(config, rateLimit={"trustProxy": "yes"}), dict(config, rateLimit={"windowMs": 0}),
        dict(config, clients=[first, first]), dict(config, clients=[dict(first, scopes=["read", "read"])]),
        dict(config, a2a=[dict(agent, cardUrl="//other.example")]),
        dict(config, a2a=[dict(agent, version="unknown")]), dict(config, a2a=[dict(agent, skills=[])]),
        dict(config, openapi=[dict(api, namespace="shop")]), dict(config, openapi=[dict(api, document="../doc.json")]),
        dict(config, openapi=[dict(api, operations={"unselected": {"public": True}})]),
        dict(config, mcp=[mcp, mcp]),
        dict(config, clients=[first, dict(first, name="write", scopes=["write"], keyEnv="AGENTGATE_WRITER")],
             mcp=[dict(mcp, tools={"lookup": {"scopes": ["read", "write"]}})]),
    ]
    for url in ["http://localhost/mcp", "http://api.example/mcp", "https://user:pass@api.example/mcp",
                "https://api.example/mcp?key=a", "https://api.example/#hash", "file:///data", "https://127.0.0.1/mcp",
                "https://[::1]/mcp", "https://10.1.1.1/mcp"]:
        yield dict(config, mcp=[dict(mcp, url=url, allowLoopback=False)])
    for changes in [{"tools": {}}, {"headers": {"authorization": "inline"}}, {"tokenEnv": "PATH"},
                    {"tokenEnv": "AGENTGATE_READER"}, {"allowLoopback": False}, {"protocolVersion": "unknown"},
                    {"namespace": "a__b"}, {"timeoutMs": -1}]:
        yield dict(config, mcp=[dict(mcp, **changes)])
    for policy in [{}, {"public": False}, {"public": True, "scopes": ["read"]}, {"scopes": []},
                   {"scopes": ["*"]}, {"scopes": ["write"]}, {"public": True, "scopse": ["read"]},
                   {"public": True, "annotations": {"readOnlyHint": "yes"}}]:
        yield dict(config, mcp=[dict(mcp, tools={"lookup": policy})])


def serve(peer, path, number, credentials, calls, violations, *, agent_only=False, proxy=False):
    def request(route, data=None, *, auth=False, markdown=False, headers_in=None):
        headers = {"cookie": "do-not-log-this", "x-private": "do-not-log-this", **(headers_in or {})}
        if auth:
            headers["authorization"] = "Bearer " + credentials["AGENTGATE_READER"]
        if markdown:
            headers["accept"] = "text/markdown"
        client = http.client.HTTPConnection("127.0.0.1", number, timeout=6)
        try:
            if data is not None:
                headers.update({"content-type": "application/json", "accept": "application/json, text/event-stream"})
                client.request("POST", route, encoded(data), headers)
            else:
                client.request("GET", route, headers=headers)
            r = client.getresponse()
            content = r.read()
            assert all(token.encode() not in content for token in credentials.values())
            return r.status, r.headers, content
        finally:
            client.close()

    def rpc(route, method, params, auth=False):
        status, _, content = request(route, {"jsonrpc": "2.0", "id": 2, "method": method, "params": params}, auth=auth)
        assert status == 200, (peer.language, route, status)
        result = json.loads(content)
        assert result["id"] == 2
        return result

    def tool(name, args, auth=False):
        return rpc("/mcp", "tools/call", {"name": name, "arguments": args}, auth)

    with tempfile.TemporaryFile() as output:
        options = ["--port", str(number)] if proxy else []
        p = subprocess.Popen([*peer.command, "connect", str(path), *options], stdin=subprocess.DEVNULL, cwd=peer.folder,
                             stdout=output, stderr=output, env=peer.env)
        try:
            deadline = time.monotonic()+25
            while True:
                if p.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError(peer.language + " Connect did not start")
                try:
                    if request("/health")[0] == 200:
                        break
                except OSError:
                    pass
                time.sleep(.05)
            status, fields, home = request("/")
            assert status == 200 and "text/html" in fields["content-type"] and "ai-catalog" in fields["link"]
            assert b"bakery__plan" not in home and b"stock__quote" not in home
            status, fields, md = request("/", markdown=True)
            assert "text/markdown" in fields["content-type"] and "accept" in fields["vary"].lower()
            assert int(fields["x-markdown-tokens"]) > 0 and b"Bakery" in md
            assert b"stock__quote" not in md
            if agent_only:
                assert b"webmcp.js" not in home and b'href="/mcp"' not in home and request("/mcp")[0] == 404
            else:
                assert b'"/webmcp.js"' in home and b'href="/mcp"' in home and b"shop__lookup" in md
                probe = {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}
                for headers, expected in [
                    ({"Origin": f"http://127.0.0.1:{number}"}, 200),
                    ({"Origin": "https://unrelated.example"}, 403),
                    ({"Host": "unrelated.example"}, 403),
                    ({"Origin": "null"}, 403),
                ]:
                    status = request("/mcp", probe, headers_in=headers)[0]
                    assert status == expected, (peer.language, headers, status, expected)
                public = rpc("/mcp", "tools/list", {})["result"]["tools"]
                assert {t["name"] for t in public} == {"stock__item", "shop__lookup"}, (peer.language, public)
                assert all(t["annotations"] == {"readOnlyHint": True} for t in public)
                authorized = rpc("/mcp", "tools/list", {}, True)["result"]["tools"]
                assert {t["name"] for t in authorized} == {"stock__item", "stock__quote", "shop__lookup"}
                before = len(calls)
                assert tool("stock__quote", {"body": {"quantity": 2}}).get("error")
                assert tool("shop__private", {}, True).get("error")
                for value in ["../", "a/b", "two%2Fitems", "", "..", "x?y", "a b"]:
                    reply = tool("stock__item", {"id": value})
                    assert reply.get("error") or reply["result"]["isError"]
                assert len(calls) == before
                assert tool("shop__lookup", {})["result"]["structuredContent"] == {"name": "Tea"}
                assert tool("stock__item", {"id": "a1", "option": "a & b"})["result"]["structuredContent"] == {"item": "loaf"}
                assert tool("stock__quote", {"body": {"quantity": 2}}, True)["result"]["structuredContent"] == {"totalCents": 2000}
                assert calls[-2:] == [("/api/items/a1?option=a+%26+b", "GET"), ("/api/quote", "POST")], calls[-2:]
                for value in ["redirect", "huge", "bad", "error", "html", "array"]:
                    reply = tool("stock__item", {"id": value})
                    assert reply["result"]["isError"] and b"private" not in encoded(reply) and b"127.0" not in encoded(reply)
            params = {"message": {"kind": "message", "role": "user", "messageId": "q",
                                  "parts": [{"kind": "text", "text": "when?"}],
                                  "metadata": {"agentgate.skill": "bakery__plan"}}}
            before = len(calls)
            assert rpc("/a2a", "message/send", params).get("error")
            assert len(calls) == before
            reply = rpc("/a2a", "message/send", params, True)
            assert reply["result"]["parts"][0]["text"] == "Friday"
            assert not violations, violations
        finally:
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait()
            output.seek(0)
            logs = output.read()
            assert all(token.encode() not in logs for token in credentials.values()) and b"do-not-log-this" not in logs


def checks(peer):
    credentials = {"AGENTGATE_"+key: secrets.token_hex(26) for key in ["READER", "MCP", "A2A", "API"]}
    with loopback(credentials) as (upstream, calls, violations):
        number = port()
        config, mcp, doc = declarations(upstream, number)
        path = peer.folder / "gateway.json"
        api = peer.folder / "inventory.json"
        api.write_bytes(encoded(doc))
        (peer.folder / "peer.json").write_bytes(encoded(mcp))

        def run(config, *args, status=1):
            path.write_bytes(config if isinstance(config, bytes) else encoded(config))
            result = peer.command_line("connect", str(path), *args)
            assert all(token.encode() not in result.stdout + result.stderr for token in credentials.values())
            assert result.returncode == status, (peer.language, peer.runs, args, result.returncode, result.stderr[-180:])
            return result.stdout

        for value in invalid_configs(config, mcp):
            run(value, "--validate")
        for flags in (["--validate", "--check"], ["--validate", "--host", "example.org"],
                      ["--validate", "--port", "0"], ["--validate", "--other"]):
            run(config, *flags)
        path_item = doc["paths"]["/items/{id}"]
        for path_name, item in [
            ("/items/{id}/{id}", path_item), ("/../{id}", path_item), ("/missing", path_item),
            ("/items/{id}", {"get": dict(path_item["get"], parameters=[{"in": "header", "name": "id"}])}),
            ("/items/{id}", {"get": dict(path_item["get"], parameters=[{"in": "query", "name": "id"}])}),
            ("/items/{id}", {"get": dict(path_item["get"], requestBody={"content": {"application/json": {}}})}),
        ]:
            api.write_bytes(encoded(dict(doc, paths={path_name: item, "/quote": doc["paths"]["/quote"]})))
            run(config, "--validate")
        api.write_bytes(encoded(doc))
        remote = dict(namespace="shop", url="https://provider.example/mcp", protocolVersion="2026-07-28",
                      tools={"lookup": dict(public=True)})
        run(dict(version=1, site=config["site"], mcp=[remote]), "--validate", status=0)
        assert b"valid" in run(config, "--validate", status=0)
        run(config, "--check")
        peer.env.update(credentials, AGENTGATE_MCP=credentials["AGENTGATE_READER"])
        run(config, "--check")
        assert not calls
        peer.env.update(credentials)
        assert b"discovery passed" in run(config, "--check", status=0)
        assert sorted(calls) == sorted([("/card", "GET")] + [("/mcp", x) for x in
                                               ["initialize", "notifications/initialized", "tools/list"]]), calls
        serve(peer, path, number, credentials, calls, violations)
        new_port = port()
        isolated = dict(config, mcp=[], openapi=[], site=dict(config["site"], url=f"http://127.0.0.1:{new_port}"))
        path.write_bytes(encoded(isolated))
        serve(peer, path, new_port, credentials, calls, violations, agent_only=True)
        path.write_bytes(encoded(dict(config, site=dict(config["site"], url="https://shop.example"))))
        serve(peer, path, port(), credentials, calls, violations, proxy=True)
        print(f"PASS {peer.language} Connect {peer.runs} configuration checks and three gateway launches", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    for lang in parser.parse_args().languages or LANGUAGES:
        assert lang in LANGUAGES
        with tempfile.TemporaryDirectory() as folder:
            peer = Peer(lang, Path(folder))
            if lang == "typescript" and os.environ.get("AGENTGATE_TEST_INSTALL"):
                peer.command[1] = str(Path(os.environ["AGENTGATE_TEST_INSTALL"]) /
                                      "node_modules/@bdbrown4/agentgate/bin/agentgate.js")
            checks(peer)

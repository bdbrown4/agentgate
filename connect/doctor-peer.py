"""Deterministic stdio peer for local Doctor conformance. No network or business operations."""
import json
import os
from pathlib import Path
import sys
import time

mode, trace = sys.argv[1:]
modern = "2026-07-28"
schema = {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"], "additionalProperties": False}
tool = {"name": "lookup", "inputSchema": schema, "description": "Find a sample.", "annotations": {"readOnlyHint": True}}
assert "DOCTOR_DO_NOT_INHERIT" not in os.environ
print("private-stderr-marker", file=sys.stderr)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg["method"]
    with Path(trace).open("a", encoding="utf-8") as f:
        f.write(method + "\n")
    if mode == "stall":
        time.sleep(10)
    if method == "notifications/initialized":
        continue
    out = {"jsonrpc": "2.0", "id": msg["id"]}
    if method == "server/discover":
        if mode in ("legacy-version", "unsupported", "mixed-revisions", "invalid-revisions"):
            supported = {"legacy-version": ["2025-11-25"], "unsupported": ["2023-01-01"],
                         "mixed-revisions": ["2025-11-25", modern], "invalid-revisions": ["2025-11-25", None]}
            out["error"] = {"code": -32022, "message": "Unsupported protocol", "data": {"supported": supported[mode]}}
        elif mode == "legacy":
            out["error"] = {"code": -32601, "message": "private-rpc-marker"}
        else:
            out["result"] = {"supportedVersions": [modern], "capabilities": {"tools": {}},
                             "protocolVersion": modern, "resultType": "complete"}
    elif method == "initialize":
        out["result"] = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                         "serverInfo": {"name": "test", "version": "1"}}
    elif method == "tools/list":
        if mode == "conversation" and "cursor" not in msg["params"]:
            for request_id, name in [("health", "ping"), (msg["id"], "roots/list")]:
                print(json.dumps({"jsonrpc": "2.0", "method": name, "id": request_id}), flush=True)
                reply = json.loads(sys.stdin.readline())
                assert reply["jsonrpc"] == "2.0" and reply["id"] == request_id
                if name == "ping":
                    assert reply["result"] == {}
                else:
                    assert reply["error"]["code"] == -32601
            print(json.dumps({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"}), flush=True)
        value = dict(tool)
        if mode == "bad-hint":
            value["annotations"] = {"readOnlyHint": "true"}
        if mode == "bad-schema":
            value["inputSchema"] = {"type": "object", "properties": {"nested": {"type": "nonsense"}}}
        if mode == "integer":
            value["inputSchema"] = {"type": "object", "properties": {
                "id": {"type": "integer", "enum": [1], "const": 1}}}
        if mode == "conflict":
            value["annotations"] = {"readOnlyHint": True, "destructiveHint": True}
        if mode == "compact":
            value["inputSchema"] = {"type": "object", "properties": {"responseMode": {"enum": ["compact", "full"]}}}
        result = {"tools": [value], "ttlMs": 10, "cacheScope": "private"}
        if "cursor" not in msg["params"]:
            result["nextCursor"] = "next"
        else:
            result["tools"] = [{"name": "second", "inputSchema": {"type": "object"}, "description": "Another tool."}]
            if mode == "loop":
                result["nextCursor"] = "next"
            if mode == "duplicate":
                result["tools"] = [value]
        out["result"] = result
    elif method == "tools/call":
        assert msg["params"]["name"] == "lookup"
        assert msg["params"]["arguments"] == {"id": 1 if mode == "integer" else "private-case-marker"}
        out["result"] = {"content": [{"type": "text", "text": "private-result-marker"}],
                         "structuredContent": {"ok": True, "rows": [1, 2]}}
        if mode.startswith("malformed-"):
            out["result"]["content"].append({"type": mode.removeprefix("malformed-")})
        if mode == "mixed":
            out["result"]["content"].extend([
                {"type": "image", "mimeType": "image/png", "data": "AA=="},
                {"type": "audio", "mimeType": "audio/wav", "data": "AA=="},
                {"type": "resource_link", "uri": "file:///local", "name": "Local"},
                {"type": "resource", "resource": {"uri": "file:///local", "text": "example"}},
            ])
        if mode == "array-result":
            out["result"]["structuredContent"] = [1]
    print(json.dumps(out), flush=True)

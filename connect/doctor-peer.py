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
        if mode == "legacy":
            out["error"] = {"code": -32601, "message": "private-rpc-marker"}
        else:
            out["result"] = {"supportedVersions": [modern], "capabilities": {"tools": {}},
                             "protocolVersion": modern, "resultType": "complete"}
    elif method == "initialize":
        out["result"] = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                         "serverInfo": {"name": "test", "version": "1"}}
    elif method == "tools/list":
        value = dict(tool)
        if mode == "bad-hint":
            value["annotations"] = {"readOnlyHint": "true"}
        if mode == "bad-schema":
            value["inputSchema"] = {"type": "object", "properties": {"nested": {"type": "nonsense"}}}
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
        assert msg["params"]["arguments"] == {"id": "private-case-marker"}
        out["result"] = {"content": [{"type": "text", "text": "private-result-marker"}],
                         "structuredContent": {"ok": True, "rows": [1, 2]}}
    print(json.dumps(out), flush=True)

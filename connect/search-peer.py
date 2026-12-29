"""Disposable stdio peer for the search-quality contract. No external data or service."""
import json
from pathlib import Path
import sys

mode, trace = sys.argv[1:]
cache = {"cacheScope": "private", "ttlMs": 0, "resultType": "complete"}
results = [[], ["a"], ["x"], ["x", "a", "a"], ["z"], [], ["a", "b"], ["x", "b"]]


def record(value):
    with Path(trace).open("a", encoding="utf-8") as stream:
        print(value, file=stream)


record("started")
print("private-stderr", file=sys.stderr)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg["method"]
    if "id" not in msg:
        continue
    if method == "server/discover":
        data = {**cache, "capabilities": {"tools": {}}, "supportedVersions": ["2026-07-28"]}
    elif method == "initialize":
        data = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                "serverInfo": {"name": "local-catalog", "version": "1"}}
    elif method == "tools/list":
        def tool(name, hints):
            return {"name": name, "description": "Search the local catalog",
                    "inputSchema": {"type": "object", "required": ["query"],
                                    "properties": {"query": {"type": "string"}}},
                    "annotations": hints}
        hints = {"readOnlyHint": True}
        other = {} if mode == "unmarked" else dict(hints, destructiveHint=mode == "conflict")
        data = {**cache, "tools": [tool("lookup", hints), tool("other", other)]}
    elif method == "tools/call":
        query = msg["params"]["arguments"]["query"]
        i = int(query.rsplit("-", 1)[1])
        record(i)
        products = [{"sku": "private-id-" + key} for key in results[i]]
        data = {"content": [{"type": "text", "text": "private-text"}],
                "structuredContent": {"page": {"items": products}}}
        if i == 5:
            if mode == "bad-path":
                data["structuredContent"] = {"products": []}
            elif mode == "bad-id":
                data["structuredContent"]["page"]["items"] = [{"sku": 1}]
            elif mode == "error":
                data["isError"] = True
            elif mode == "partial":
                data["resultType"] = "input_required"
    else:
        raise AssertionError(method)
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": data}), flush=True)

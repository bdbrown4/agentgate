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
        if mode in ("blank-revision", "space-revision"):
            versions = ["" if mode == "blank-revision" else " \t ", "2025-11-25"]
            out["error"] = {"code": -32022, "message": "Unsupported protocol", "data": {"supported": versions}}
        elif mode == "bad-legacy-error":
            out["error"] = {"code": -32601}
        elif mode == "other-legacy-error":
            out["error"] = {"code": -32001, "message": "Legacy peer"}
        elif mode in ("legacy-version", "unsupported", "mixed-revisions", "invalid-revisions"):
            supported = {"legacy-version": ["2025-11-25"], "unsupported": ["2023-01-01"],
                         "mixed-revisions": ["2025-11-25", modern], "invalid-revisions": ["2025-11-25", None]}
            out["error"] = {"code": -32022, "message": "Unsupported protocol", "data": {"supported": supported[mode]}}
        elif mode in ("legacy", "conversation", "long-request", "bad-params"):
            out["error"] = {"code": -32601, "message": "private-rpc-marker"}
        else:
            out["result"] = {"supportedVersions": [modern], "capabilities": {"tools": {}},
                             "protocolVersion": modern, "resultType": "complete"}
            if mode.startswith("compact-"):
                out["result"]["instructions"] = {
                    "compact-named": 'For lookup, set responseMode to "compact".',
                    "compact-unrelated": 'For second, use compact unless you need images.',
                    "compact-both": 'lookup: prefer compact. For second, use compact when possible.',
                    "compact-implicit": "Use compact when possible.",
                    "compact-ambiguous": "Use compact when possible.",
                }.get(mode, "")
            if mode == "mixed-success":
                out["result"]["supportedVersions"].append(None)
            if mode == "null-info":
                out["result"]["serverInfo"] = None
    elif method == "initialize":
        out["result"] = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                         "serverInfo": {"name": "test", "version": "1"}}
    elif method == "tools/list":
        # Each malformed line is followed by a correct response. A reader
        # that silently skips invalid frames will mistakenly report success.
        notice = {"jsonrpc": "2.0", "method": "notifications/tools/list_changed", "params": {}}
        frames = {
            "notice": notice,
            "notice-array": dict(notice, params=[]),
            "notice-null": dict(notice, params=None),
            "notice-result": dict(notice, result={}),
            "notice-error": dict(notice, error={"code": -32601, "message": "Bad notice"}),
            "notice-empty": dict(notice, method=""),
            "notice-typed": dict(notice, method=1),
            "wrong-id": dict(out, id=29, result={}),
            "string-id": dict(out, id=str(msg["id"]), result={}),
            "no-id": {"jsonrpc": "2.0", "result": {}},
        }
        if mode in frames:
            print(json.dumps(frames[mode]), flush=True)
        if mode == "decimal-id":
            out["id"] = float(msg["id"])
        if mode in ("modern-request", "long-request", "bad-params"):
            request = {"jsonrpc": "2.0", "method": "ping", "id": "x" * 257 if mode == "long-request" else "health"}
            if mode == "bad-params":
                request["params"] = []
            print(json.dumps(request), flush=True)
            continue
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
        if mode.startswith("schema-"):
            # All cases target the same harmless test peer. A case plan is local;
            # the listing supplies only its input constraints.
            identifier = {"type": "string", "pattern": "^[a-z]+-[a-z]+-[a-z]+$"}
            ref = {"$ref": "#/$defs/id"}
            variants = {
                "pattern": identifier,
                "pattern-reject": dict(identifier, pattern="^number$"),
                "reference": ref,
                "bad-reference": {"$ref": "#/$defs/absent"},
                "reference-reject": {"$ref": "#/$defs/negative"},
                "reference-cycle": {"$ref": "#/$defs/self"},
                "choice": {"oneOf": [identifier, {"type": "number"}]},
                "ambiguous-choice": {"oneOf": [identifier, {"type": "string"}]},
                "extension": {"type": "string", "x-description": "local"},
                "date-time": {"type": "string", "format": "date-time"},
                "annotated-format": {"type": "string", "format": "catalog-id"},
                "unsupported": {"not": {"const": "absent"}},
                "unsupported-pattern": {"type": "string", "pattern": "(?=item)"},
                "combine": {"allOf": [{"minLength": 1}, {"anyOf": [ref, {"type": "null"}]}]},
                "object-union": {"type": ["string", "null"], "enum": ["private-case-marker", None]},
                "last-invalid": ref,
            }
            value["inputSchema"] = dict(schema, properties={"id": variants[mode[7:]]})
            value["inputSchema"]["$defs"] = {"id": identifier, "negative": {"type": "number"},
                                             "self": {"$ref": "#/$defs/self"}}
        if mode == "integer":
            value["inputSchema"] = {"type": "object", "properties": {
                "id": {"type": "integer", "enum": [1], "const": 1}}}
        if mode == "conflict":
            value["annotations"] = {"readOnlyHint": True, "destructiveHint": True}
        if mode.startswith("compact"):
            choice = [{"const":"full"}, {"const":"compact"}]
            spec = {
                "compact-not-string": {"type":"object","enum":["full","compact"]},
                "compact-no-choice": {"enum":["compact"]},
                "compact-named": {"oneOf": choice},
                "compact-any": {"anyOf": choice},
            }.get(mode, {"enum": ["compact", "full"]})
            value["inputSchema"] = {"type": "object", "properties": {"responseMode": spec}}
            if mode=="compact-unrelated-word":
                value["description"] = "A drawer for compact cars."
            if mode=="compact-any":
                value["description"] = "Choose compact output for smaller replies."
        if mode=="bad-title":
            value["title"]=False
        if mode=="unknown-name":
            value["name"]="two words"
        result = {"tools": [value], "ttlMs": 10, "cacheScope": "private"}
        if mode in ("integral-values", "fractional-length"):
            value["inputSchema"]["properties"]["id"]["minLength"] = 1.0 if mode == "integral-values" else 1.5
            result["ttlMs"] = 10.0
        if "cursor" not in msg["params"]:
            result["nextCursor"] = "next"
        else:
            result["tools"] = [{"name": "second", "inputSchema": {"type": "object"}, "description": "Another tool."}]
            if mode in ("compact-both","compact-ambiguous"):
                result["tools"][0]["inputSchema"] = value["inputSchema"]
            if mode == "loop":
                result["nextCursor"] = "next"
            if mode == "duplicate":
                result["tools"] = [value]
        out["result"] = result
    elif method == "tools/call":
        assert msg["params"]["name"] in (("lookup", "second") if mode == "two-tools" else ("lookup",))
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

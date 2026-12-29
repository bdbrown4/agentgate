"""An in-memory search tool for the Doctor tutorial. Run only through local stdio."""
import json
import sys

MENU = {
    "original": "original sourdough bread",
    "sandwich": "soft sourdough sandwich bread",
    "rolls-four": "sourdough cinnamon rolls 4",
    "rolls-dozen": "sourdough cinnamon rolls 12",
    "rolls-six": "sourdough cinnamon rolls 6",
}
TOOL = {
    "name": "find",
    "description": "Search a small example menu.",
    "annotations": {"readOnlyHint": True, "destructiveHint": False},
    "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}},
                    "required": ["query"], "additionalProperties": False},
}
CAPABILITIES = {"tools": {}}
CACHE = {"resultType": "complete", "cacheScope": "private", "ttlMs": 0}


def handle(request):
    method = request["method"]
    if method == "server/discover":
        return {**CACHE, "capabilities": CAPABILITIES, "supportedVersions": ["2026-07-28"]}
    if method == "initialize":
        return {"capabilities": CAPABILITIES, "serverInfo": {"name": "example", "version": "1"},
                "protocolVersion": "2025-11-25"}
    if method == "tools/list":
        return {**CACHE, "tools": [TOOL]}
    if method == "tools/call" and request["params"]["name"] == "find":
        words = request["params"]["arguments"]["query"].casefold().split()
        items = [{"sku": key} for key, title in MENU.items() if words and all(w in title.split() for w in words)]
        return {"content": [{"type": "text", "text": f"{len(items)} matches"}],
                "structuredContent": {"page": {"items": items}}}
    return None


if __name__ == "__main__":
    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue
        response = {"jsonrpc": "2.0", "id": request["id"]}
        result = handle(request)
        if result is None:
            response["error"] = {"code": -32601, "message": "Unknown method"}
        else:
            response["result"] = result
        print(json.dumps(response), flush=True)

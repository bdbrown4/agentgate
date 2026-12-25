"""Replay the public protocol guide, verbatim apart from two local placeholders."""
import json
from pathlib import Path
import re


GUIDE = Path(__file__).resolve().parents[1] / "docs" / "native-protocols.md"


def guide(a):
    source = GUIDE.read_text(encoding="utf-8")
    requests = re.findall(r"^```http\n(.*?)\n```$", source, re.M | re.S)
    expected = json.loads(re.search(r"^```json\n(.*?)\n```$", source, re.M | re.S)[1])
    a.verify(expected == {"totalCents": 2000, "currency": "USD", "sliced": True}, "published total")
    ids = [1, 2, 3, 4, 5, 6, None, 7, 8, 9, None, 10, 11]
    session = None
    for block, rid in zip(requests, ids, strict=True):
        head, _, body = block.partition("\n\n")
        request_line, *lines = head.splitlines()
        method, path = request_line.split()
        rpc = json.loads(body) if body else {}
        a.verify(rpc.get("id") == rid, ("guide request", rid))
        a.verify(path == ("/a2a" if rid in (10, 11) else "/mcp"), ("guide route", rid))
        a.verify(method == ("POST" if body else "DELETE"), ("guide method", rid))
        if rpc.get("method") == "tools/call":
            a.verify(rpc["params"]["name"] in ("quote_cart", "stock"), "read-only local fixture")
        headers = dict(line.split(": ", 1) for line in lines)
        if "Authorization" in headers:
            a.verify(headers["Authorization"] == "Bearer <reader>", "reader placeholder")
            headers.update(a.user)
        if "Mcp-Session-Id" in headers:
            a.verify(session and headers["Mcp-Session-Id"] == "<session>", "session placeholder")
            headers["Mcp-Session-Id"] = session
        status = 204 if method == "DELETE" else (202 if rid is None else 200)
        media = None if rid is None else ("text/event-stream" if rid == 9 else "application/json")
        fields, payload = a.request(path, method=method, headers=headers, body=body.encode() or None,
                                    status=status, media=media)
        if rid is None:
            a.verify(not payload, "no response payload")
            continue
        if rid == 9:
            # The loopback fixture emits exactly one JSON data line per event.
            frames = [json.loads(line[5:]) for line in payload.splitlines() if line.startswith("data:")]
            a.verify(len(frames) >= 2 and frames[0]["method"] == "notifications/progress"
                     and frames[0]["params"]["progressToken"] == "loaves", "progress before result")
            reply = frames[-1]
        else:
            reply = json.loads(payload)
        a.verify(reply["jsonrpc"] == "2.0" and reply["id"] == rid, ("guide correlation", rid))
        if rid == 4:
            a.verify(reply["error"]["code"] == -32602 and reply["error"]["message"] == "Unknown tool: stock",
                     "anonymous stock call")
            continue
        result = reply["result"]
        if rid == 1:
            a.verify(result["supportedVersions"][0] == "2026-07-28" and "tools" in result["capabilities"]
                     and "quote_cart" in result["instructions"], "stateless discovery")
        elif rid == 2:
            a.verify([t["name"] for t in result["tools"]] == ["quote_cart"], "anonymous inventory")
        elif rid == 3:
            a.verify(not result.get("isError") and result["structuredContent"] == expected, "compact quote")
        elif rid == 5:
            a.verify(result["structuredContent"] == {"remaining": 8}, "scoped stock")
        elif rid == 6:
            session = fields.get("mcp-session-id")
            a.verify(session and result["protocolVersion"] == "2025-11-25", "negotiated revision")
        elif rid == 7:
            a.verify(result["contents"][0]["text"] == "Pickup only.", "policy resource")
        elif rid == 8:
            a.verify(result["messages"][0]["content"]["text"] == "Pickup on Friday", "pickup prompt")
        elif rid == 9:
            a.verify(result["structuredContent"] == {**expected, "detail": "Pickup only."}, "full quote")
        elif rid in (10, 11):
            message = result if rid == 10 else result["message"]
            a.verify(message["role"] == ("agent" if rid == 10 else "ROLE_AGENT")
                     and message["parts"][1]["data"] == {"pickup": True}, ("agent reply", rid))

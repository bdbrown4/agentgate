"""Check MCP operations against a fixed oracle in all installed SDKs. No external network."""
from collections import Counter
import json
import sys
import time

from consumer import sessions, COMMANDS

VERSION = "2026-07-28"
HOUR = 3_600_000
FIELDS = ("method", "protocol", "source", "outcome")


def request(method, name=None, *, modern=False, source=None, stream=False, fail=False, notification=False):
    headers = {"content-type": "application/json", "accept": "text/event-stream" if stream else "application/json",
               "authorization": "Bearer alice", "user-agent": "private-agent", "cookie": "private-cookie"}
    params = {}
    if name:
        params.update(name=name, arguments={"private-argument": "personal-data", "fail": fail})
    if source is not None:
        headers["x-hint"] = source
    if modern:
        params["_meta"] = {"io.modelcontextprotocol/protocolVersion": VERSION,
                           "io.modelcontextprotocol/clientCapabilities": {"elicitation": {"form": {}}}}
        headers.update({"mcp-method": method, "mcp-protocol-version": VERSION})
        if name:
            headers["mcp-name"] = name
    if stream:
        params.setdefault("_meta", {})["progressToken"] = "private-progress"
    if method == "initialize":
        params.update(protocolVersion="2025-11-25", capabilities={}, clientInfo={"name": "private", "version": "1"})
    message = dict(jsonrpc="2.0", method=method, params=params)
    if not notification:
        message["id"] = "private-id"
    return dict(method="POST", path="/api/mcp?private=query", headers=headers, body=json.dumps(message))


def exercise(client):
    calls = [
        request("initialize", source="monitor"),
        request("tools/list", source="monitor"),
        request("server/discover", modern=True, source="referral"),
        request("tools/list", modern=True, source="referral"),
        request("tools/call", "quote", modern=True, stream=True, source="referral"),
        request("tools/call", "quote", fail=True, source="private-input"),
        request("tools/call", "private-missing", modern=True, source="throw"),
        request("tools/call", "reserve", source="test"),
        request("tools/call", "reserve", modern=True, source="test"),
        request("server/discover"),
        request("tools/list", source="throw"),
        request("tools/list"),
        request("notifications/initialized", notification=True),
        request("tools/call", "quote", notification=True),
        request("private-method"),
        request("ping"),
        request("tools/list", modern=True),
        request("tools/list"),
        request("tools/list"),
    ]
    calls[16]["headers"]["mcp-method"] = "tools/call"   # pre-dispatch mismatch
    calls[17]["body"] = json.dumps([dict(jsonrpc="2.0", method="tools/list", id=0),
                                   dict(jsonrpc="2.0", method="notifications/initialized"),
                                   dict(jsonrpc="2.0", method="tools/call", id=2, params={"name":"quote"})])
    calls[17]["headers"]["mcp-protocol-version"] = "2025-03-26"
    calls[18]["headers"]["authorization"] = "Bearer invalid"
    for rid in (False, None, 1.25, 2**53):
        malformed = request("tools/list")
        malformed["body"] = json.dumps(dict(jsonrpc="2.0", id=rid, method="tools/list"))
        calls.append(malformed)
    expected = Counter([
        ("initialize", "legacy", "monitor", "success"),
        ("tools/list", "legacy", "monitor", "success"),
        ("server/discover", "modern", "referral", "success"),
        ("tools/list", "modern", "referral", "success"),
        ("tools/call", "modern", "referral", "success"),
        ("tools/call", "legacy", "unattributed", "error"),
        ("tools/call", "modern", "unattributed", "error"),
        ("tools/call", "legacy", "test", "pending"),
        ("tools/call", "modern", "test", "pending"),
        ("server/discover", "legacy", "unattributed", "error"),
        *(("tools/list", "legacy", "unattributed", "success") for _ in range(3)),
        ("tools/call", "legacy", "unattributed", "success"),
    ])
    start = time.time_ns() // 1_000_000 // HOUR * HOUR
    result = client("approval", action="http", analytics=calls)
    end = time.time_ns() // 1_000_000 // HOUR * HOUR
    statuses = [r["status"] for r in result["responses"]]
    assert statuses[:19] == [200]*12 + [202,202,200,200,400,200,401] and all(s in (200,400) for s in statuses[19:]), (client.name, statuses)
    replies = [r["body"] for r in result["responses"]]
    assert "data:" in replies[4] and "private" in replies[4]
    # A tool can also return a business approval. Only the gateway can suspend a call.
    assert json.loads(replies[5])["result"]["structuredContent"]["approval"]["status"] == "pending"
    assert json.loads(replies[5])["result"]["isError"]
    assert "error" in json.loads(replies[6])
    assert json.loads(replies[7])["result"]["structuredContent"]["approval"]["status"] == "pending"
    assert json.loads(replies[8])["result"]["resultType"] == "input_required"
    assert len(json.loads(replies[17])) == 2
    for kind in ("events", "snapshot"):
        observed = Counter()
        seen = set()
        for row in result[kind]:
            # A strict allowlist, including unknown/throwing source tags, request IDs and rejected tools.
            assert set(row) == {*FIELDS, "hour", "count"}, (client.name, kind, set(row))
            assert start <= row["hour"] <= end and not row["hour"] % HOUR
            key = tuple(row[k] for k in FIELDS)
            assert key in expected, (client.name, kind, key)
            assert type(row["count"]) is int and row["count"] >= 1
            if kind == "events":
                assert row["count"] == 1
            else:
                assert (row["hour"], key) not in seen
                seen.add((row["hour"], key))
            observed[key] += row["count"]
        assert observed == expected, (client.name, kind, observed-expected, expected-observed)
    print(f"PASS {client.name}: {len(calls)} HTTP requests, {expected.total()} MCP operations, {len(expected)} groups")


if __name__ == "__main__":
    with sessions(sys.argv[1:] or list(COMMANDS)) as peers:
        for peer in peers:
            peer("open", store="memory", namespace="mcp_analytics")
            exercise(peer)

"""Compare generated metadata including host defaults, aliases and negotiated server identity."""
from __future__ import annotations

import json
import sys
from consumer import COMMANDS, sessions

SKILLS = [
    {"id": "one", "name": "Pick a date", "description": "Show available times."},
    {"id": "two", "name": "Plan", "description": "Plan an order.", "tags": ["calendar", "plan"],
     "examples": ["Can I collect on Friday?"]},
]
CURRENT = "2026-07-28"
REVISION = "2025-11-25"


def scenarios():
    yield "defaults", {}
    yield "details", dict(siteName="Proof & Crumb", description="Order pickup.", skills=SKILLS)
    yield "namespace", dict(siteName="team.com/Name", skills=SKILLS)
    for i, title in enumerate(("MENU", "...Coffee... + pie!", "  ", "零售", ".._..", "..-Store.-",
                               "A b " * 60, "local.example/Merch", "host/" + "q" * 200, "SUPPLY_2",
                               "Bread 🍞 / Bakery", "Winter café ✨")):
        yield f"identity-{i}", dict(server={"name":title, "version":"7.2.1"}, skills=SKILLS)
    for i, detail in enumerate(("  Count and reserve  ", "    ", "Q" * 123, "Bread 🥐" * 21, "a" * 99 + "🥞b", "🎯" * 101)):
        yield f"description-{i}", dict(description=detail)
    yield "instructions", dict(instructions="  Check stock, then quote. \n ")
    yield "extra-revision", dict(versions=["2027-01-01"], server={"name":"Stock", "version":"2.0.1"})


def requests(settings):
    def get(path, headers=None):
        return dict(path="/api/" + path, method="GET", headers=headers or {})
    yield "catalog", get(".well-known/ai-catalog.json")
    yield "connection", get("mcp/server-card")
    yield "alias", get(".well-known/mcp/server-card.json")
    yield "tool", get(".well-known/mcp-server-card.json")
    yield "legacy", get(".well-known/agent.json")
    yield "agent", get(".well-known/agent-card.json")
    yield "modern", get(".well-known/agent-card.json", {"A2A-Version":"1.0"})
    for revision in (REVISION, *settings.get("versions", [])):
        body = dict(jsonrpc="2.0", id=1, method="initialize", params={"protocolVersion":revision})
        yield "initialize", dict(path="/api/mcp", method="POST", body=json.dumps(body),
                                 headers={"Content-Type":"application/json", "Authorization":"Bearer read"})
    yield "discover", dict(path="/api/mcp", method="POST", body=json.dumps({
        "jsonrpc":"2.0", "id":2, "method":"server/discover", "params":{
            "_meta":{"io.modelcontextprotocol/protocolVersion":CURRENT, "io.modelcontextprotocol/clientCapabilities":{}}}}),
        headers={"Content-Type":"application/json", "Authorization":"Bearer read",
                 "Mcp-Protocol-Version":CURRENT, "Mcp-Method":"server/discover"})


def diff(expected, item, path):
    if type(expected) is type(item) is dict:
        for name in sorted(expected.keys() | item.keys()):
            yield from diff(expected.get(name, ...), item.get(name, ...), path + "." + name)
    elif type(expected) is type(item) is list and len(expected) == len(item):
        for i, (left, right) in enumerate(zip(expected, item, strict=True)):
            yield from diff(left, right, f"{path}[{i}]")
    elif type(expected) is not type(item) or expected != item:
        yield f"{path} {ascii(expected)[:60]} != {ascii(item)[:60]}"


def exercise(client, settings):
    labels, calls = zip(*requests(settings))
    data = client("routing", origins=[], private=False, paths=[], requests=calls, **settings)
    for label, response in zip(labels, data["replies"], strict=True):
        assert response["status"] == 200, (client.name, label, response)
        body = json.loads(response["body"])
        if label in ("initialize", "discover"):
            body = body["result"]
        if not settings.get("server"):
            # The implementation reports its own package version.
            if label in ("connection", "alias", "tool"):
                version = body
            elif label == "initialize":
                version = body["serverInfo"]
            elif label == "discover":
                version = body["_meta"]["io.modelcontextprotocol/serverInfo"]
            else:
                version = None
            if version is not None:
                assert version.get("version")
                version["version"] = "<package>"
        yield label, body


if __name__ == "__main__":
    names = list(dict.fromkeys(["typescript", *(sys.argv[1:] or COMMANDS)]))
    total = 0
    issues = {}
    with sessions(names) as peers:
        for peer in peers:
            peer("open", store="memory", namespace="discovery")
        reference, *others = peers
        for scenario, options in scenarios():
            expected = list(exercise(reference, options))
            total += len(expected)
            for peer in others:
                actual = list(exercise(peer, options))
                for (path, left), (_, right) in zip(expected, actual, strict=True):
                    for message in diff(left, right, path):
                        key = peer.name, message.split(" ")[0]
                        if key not in issues:
                            print(peer.name, scenario, message, flush=True)
                        issues[key] = issues.get(key, 0) + 1
    if issues:
        raise SystemExit(f"FAIL {sum(issues.values())} differences across {len(issues)} fields")
    print("PASS", total, "card and handshake responses per runtime across", ", ".join(names))

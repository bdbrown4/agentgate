"""Block callbacks explicitly so cancellation, deadlines and late side effects are observable."""
from collections import Counter
import json
import sys
from consumer import COMMANDS, sessions


def request(modern, rid, *, token="alice", cancel=False, slot=0):
    method = "notifications/cancelled" if cancel else "tools/call"
    params = {"requestId": rid} if cancel else {"name": "fold", "arguments": {"slot": slot}}
    fields = {"Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + token}
    if modern:
        version = "2026-07-28"
        fields.update({"MCP-Protocol-Version": version, "MCP-Method": method})
        params["_meta"] = {"io.modelcontextprotocol/protocolVersion": version,
                           "io.modelcontextprotocol/clientCapabilities": {}}
        if not cancel:
            fields["MCP-Name"] = "fold"
    rpc = {"jsonrpc": "2.0", "method": method, "params": params}
    if not cancel:
        rpc["id"] = rid
    return dict(method="POST", path="/mcp", headers=fields, body=json.dumps(rpc))


def exercise(peer, modern, phase, case):
    first = 7
    ids = [first]
    if case == "ambiguous":
        ids.append(first)
    if case == "typed":
        ids.append(str(first))
    if case == "two-users":
        ids.append(first)
    timeout = 45 if case in ("deadline", "slow") else 3000
    cancel = None
    if case not in ("deadline", "slow"):
        cancel = request(modern, "7" if case == "other-type" else first, cancel=True,
                         token="bob" if case == "other-user" else "alice")
    calls = [request(modern, rid, slot=i, token="bob" if i and case == "two-users" else "alice")
             for i, rid in enumerate(ids)]
    interrupted = case in ("cancel", "typed", "two-users", "deadline")
    item = peer("cancel", calls=calls, cancel=cancel, phase=phase, timeout=timeout, wait=interrupted,
                delay=100 if case == "slow" else 0)
    context = peer.name, modern, phase, case, item
    assert item["ack"] == (202 if cancel else 0), context
    assert len(item["replies"]) == len(ids), context
    expected = Counter()
    for index, reply in enumerate(item["replies"]):
        stop = interrupted and index == 0
        steps = ["parse", "approval"] if phase == "approval" else ["parse", "before", "run", "after"]
        expected.update(steps[:steps.index(phase) + 1] if stop else steps)
        if stop and case != "deadline":
            assert reply["status"] == 202 and reply["body"] == "", context
            continue
        assert reply["status"] == 200, context
        body = json.loads(reply["body"])
        assert body.get("id") == ids[index] and "result" in body, context
        result = body["result"]
        if case == "deadline":
            assert result.get("isError") and "timed out" in result["content"][0]["text"], context
        elif phase == "approval":
            assert result["structuredContent"]["approval"]["status"] == "pending", context
        else:
            assert result["content"] == [{"type": "text", "text": "done"}], context
    assert Counter(item["trace"]) == expected, (context, expected)
    desired = Counter()
    if interrupted:
        desired["error" if case == "deadline" else "cancelled"] += 1
    desired["pending" if phase == "approval" else "success"] += len(ids) - int(interrupted)
    actual = Counter()
    for row in item["counts"]:
        assert row["source"] == "unattributed" and row["method"] == "tools/call", context
        assert row["protocol"] == ("modern" if modern else "legacy"), context
        actual[row["outcome"]] += row["count"]
    assert actual == desired, (context, desired, actual)


def cases():
    for phase in ("parse", "before", "run", "after", "approval"):
        yield phase, "cancel"
    for phase in ("before", "run", "after"):
        yield phase, "deadline"
    for phase in ("parse", "approval"):
        yield phase, "slow"
    for case in ("ambiguous", "typed", "two-users", "other-type", "other-user"):
        yield "run", case


if __name__ == "__main__":
    with sessions(sys.argv[1:] or COMMANDS) as peers:
        for p in peers:
            n = 0
            for modern in (False, True):
                for phase, case in cases():
                    p("open", store="memory", namespace="interrupt")
                    exercise(p, modern, phase, case)
                    n += 1
            print("PASS", p.name, n, "MCP interruptions, typed and ambiguous IDs, callers and phase boundaries", flush=True)

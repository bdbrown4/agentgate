"""Journal ownership, uncertain effects and cross-runtime retries."""
import argparse
import hashlib
import secrets

from consumer import COMMANDS, sessions, race

ARGS = {"z": True, "n": [0.000001, 0.00000001, -0.0, 1e21, 1e20, 12.0, None],
        "a": {"\ue000": "\n", "😋": "🥖<> & \u2028", "required": ["z", "y"]}}
ENCODED = '{"a":{"required":["z","y"],"😋":"🥖<> & \u2028","\ue000":"\\n"},"n":[0.000001,1e-8,0,1e+21,100000000000000000000,12,null],"z":true}'
HASH = hashlib.sha256(ENCODED.encode()).hexdigest()
INITIAL = dict(action="begin", caller="alice", tool="write", args=ARGS)


def contract(c):
    def op(action, ident="single", caller="alice", **kwargs):
        return c("journal", action=action, id=ident, caller=caller, **kwargs)
    assert op("stable", args=ARGS) == {"encoded": ENCODED, "hash": HASH}, (c.name, op("stable", args=ARGS))
    first = op("begin", args=ARGS, tool="write")
    assert first["created"] and first["record"]["argsHash"] == HASH
    assert first["record"]["status"] == "pending" and first["record"]["attempt"] == 1
    assert "args" not in first["record"]
    assert op("begin", args=dict(reversed(list(ARGS.items()))), tool="write") == {**first, "created": False}
    for args, caller, tool in [(ARGS, "bob", "write"), ({}, "alice", "write"), (ARGS, "alice", "read")]:
        assert op("begin", caller=caller, tool=tool, args=args) == {"error": "OperationConflictError"}
    for action in ("status", "get"):
        assert op(action, caller="bob") is None
    for action in ("cancel", "retry"):
        assert op(action, caller="bob") == {"error": "OperationOwnershipError"}
    assert op("status", caller="admin") == "pending"
    assert op("start")["status"] == "running"
    assert op("retry")["reason"] == "already in flight"
    assert op("start") == {"error": "OperationTransitionError"}
    assert op("markUnknown", detail="disconnected")["error"] == "disconnected"
    assert op("retry")["allowed"] is False
    assert op("reconcile", outcome={"status": "failed", "note": "no charge"})["reconciledAs"] == "failed"
    assert op("retry")["record"]["attempt"] == 2
    assert op("fail", detail="aborted")["status"] == "failed"
    assert op("retry")["allowed"]
    assert op("cancel", caller="admin")["status"] == "cancelled"
    assert op("retry")["allowed"] is False
    assert op("retry", force=True)["record"]["restartedFrom"] == "cancelled"
    op("cancel")
    paid = op("succeed", detail="ref")
    assert paid["lateOutcome"] and paid["resultRef"] == "ref"
    assert op("retry", force=True)["reason"] == "already succeeded"
    op("begin", "retry", args={}, tool="send", safe=True)
    op("markUnknown", "retry")
    assert op("retry", "retry")["record"]["restartedFrom"] == "unknown"
    op("markUnknown", "retry")
    op("reconcile", "retry", outcome={"status": "succeeded", "resultRef": "ok"})
    assert op("retry", "retry", force=True)["allowed"] is False
    c("set", key="operations:legacy", value=dict(first["record"], id="legacy"))
    assert op("status", "legacy") == "pending"
    assert c("get", key="operations:op:legacy")["argsHash"] == HASH
    op("fenceLegacyId", "pay:old")
    assert c("get", key="operations:pay:old")["tool"] == "agentgate:downgrade-fence"
    assert op("get", "pay:old") is None
    if c.name != "typescript":  # the original exposes migrate as CLI only
        c("set", key="operations:new", value=dict(first["record"], id="new"))
        assert op("migrate", to="op")["copied"] == 1
        assert c("get", key="operations:op:new") is None
        assert op("migrate", to="op", apply=True)["applied"]
        assert op("migrate", to="op", apply=True)["copied"] == 0
        op("begin", "pay2:scope:once", args=ARGS, tool="pay")
        refusal = op("migrate", to="legacy", apply=True)
        assert not refusal["applied"] and refusal["blocked"][0]["state"] == "in-flight"
        assert c("get", key="operations:single") is None
    c("clear")


def interop(clients):
    for index, first in enumerate(clients):
        ident = "purchase:" + str(index)
        records = race(clients, dict(op="journal", id=ident, **INITIAL), 5)
        assert sum(1 for row in records if row["created"]) == 1
        assert all(r["record"] == records[0]["record"] for r in records)
        results = race(clients, dict(op="journal", action="start", id=ident), 5)
        assert sum(r.get("status") == "running" for r in results) == 1
        assert sum(r.get("error") == "OperationTransitionError" for r in results) == len(results) - 1
        first("journal", id=ident, action="markUnknown")
        peer = clients[(index+1) % len(clients)]
        assert not peer("journal", id=ident, action="retry", caller="alice")["allowed"]
        peer("journal", id=ident, action="reconcile", outcome={"status": "succeeded", "resultRef": "proof"})
        assert all(c("journal", id=ident, action="get", caller="alice")["resultRef"] == "proof" for c in clients)
    clients[0]("clear")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--external", action="store_true")
    options = parser.parse_args()
    with sessions(options.languages or list(COMMANDS)) as clients:
        for c in clients:
            c("open", store="memory", namespace="journal")
            contract(c)
            interop([c])
            print("PASS", c.name, "ownership, transitions, argument digests and retries", flush=True)
        for backend in ["sqlite"] + (["postgres", "redis"] if options.external else []):
            namespace = "journal_" + secrets.token_hex(6)
            for c in clients:
                c("open", store=backend, namespace=namespace)
            interop(clients)
            print("PASS", len(clients), backend, "journal contention and handoffs", flush=True)

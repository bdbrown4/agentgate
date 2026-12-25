"""A2A message shapes, reply modes, task ownership and durable cross-worker state."""
import argparse
import hashlib
import json
import secrets
import time

from consumer import COMMANDS, sessions


def replies(c):
    assert c("tasks", action="evict") == [True, False, True], c.name
    for modes, text, data in [(None, True, True), ([], True, True), (["*/*"], True, True),
                              (["text/plain"], True, False), (["text/*", "application/json"], True, True),
                              (["image/png", "text/*"], True, False), (["application/*"], False, True),
                              ([" Application/JSON ; q=0.4"], False, True), (["image/png"], False, False)]:
        for value in ["No pickup", {"name": "Toast & jam 🥞", "total": 800, "delivery": False}]:
            r = c("tasks", action="reply", modes=modes, value=value)
            assert r["modes"] == dict(text=text, data=data, supported=text or data), (c.name, r)
            parts = r["parts"]
            if isinstance(value, str):
                assert parts == ([dict(kind="data", data=dict(error=value))] if data and not text
                                 else [dict(kind="text", text=value)])
            elif not (text or data):
                assert parts == [dict(kind="text", text="Please request text/plain or application/json.")]
            else:
                assert len(parts) == int(text)+int(data)
                if text:
                    assert parts[0]["kind"] == "text" and json.loads(parts[0]["text"]) == value
                if data:
                    assert parts[-1] == dict(kind="data", data=value)


def rpc(c, method, params, event=None, who="alice", error=None, modern=False, **extra):
    headers = {"content-type":"application/json"}
    if who is not None:
        headers["authorization"] = "Bearer " + who
    if modern:
        headers["a2a-version"] = "1.0"
    result = c("tasks", method="POST", path="/a2a", headers=headers, event=event,
               body=json.dumps(dict(jsonrpc="2.0",id="t",method=method,params=params)), **extra)
    assert result["status"] == 200, (c.name, result)
    msg = json.loads(result["body"])
    assert msg["jsonrpc"] == "2.0" and msg["id"] == "t"
    if error:
        assert msg["error"]["code"] == error, (c.name, msg)
        return
    assert "result" in msg, (c.name, msg)
    return msg["result"]


def exercise(peers, i):
    a, b, c, d, e = (peers[(i+j) % len(peers)] for j in range(5))
    key = "t-" + secrets.token_hex(4)
    message = dict(kind="message", role="user", messageId="first", parts=[dict(kind="text", text="Pickup?")])
    task = dict(kind="task", id=key, contextId="cart", status=dict(state="submitted"),
                metadata=dict(channel="cart"), history=[message, dict(message, messageId="second")])
    for modes in [None, [1], [" "], ["ok", ""]]:
        rpc(a, "message/send", dict(message=message, configuration=dict(acceptedOutputModes=modes)), task, error=-32602)
    rpc(a, "message/send", dict(message=message), task)
    owner = "key:" + hashlib.sha256(b"alice").hexdigest()[:8]
    assert b("get", key="a2a:task:" + key)["metadata"] == dict(channel="cart", owner=owner)
    for verb in ["tasks/get", "tasks/cancel"]:
        rpc(b, verb, dict(id=key), who="bob", error=-32001)
        rpc(b, verb, dict(id=key), who=None, allowAnonymous=True, error=-32001)
        rpc(b, verb, dict(id=key), scopes=["other"], error=-32001)
    follow = dict(message=dict(message, taskId=key))
    rpc(b, "message/send", follow, task, who="bob", error=-32001)
    rpc(b, "message/send", follow, task, who=None, allowAnonymous=True, error=-32001)
    result = rpc(b, "tasks/get", dict(id=key, historyLength=1), scopes=["talk"])
    assert result["history"] == task["history"][-1:]
    assert "history" not in rpc(c, "tasks/get", dict(id=key, historyLength=0))
    assert len(rpc(d, "tasks/get", dict(id=key))["history"]) == 2
    rpc(c, "message/send", follow, dict(kind="status-update",taskId=key,status=dict(state="working")))
    part = dict(artifactId="one", parts=[dict(kind="text", text="Friday")])
    rpc(d, "message/send", follow, dict(kind="artifact-update",taskId=key,artifact=part))
    seen = rpc(e, "tasks/get", dict(id=key))
    assert seen["status"]["state"] == "working" and seen["artifacts"] == [part], (e.name, seen)
    assert seen["metadata"]["owner"] == owner
    current = rpc(e, "GetTask", dict(id=key), modern=True)
    assert current["status"]["state"] == "TASK_STATE_WORKING", current
    assert rpc(e, "tasks/cancel", dict(id=key))["status"]["state"] == "canceled"
    rpc(a, "tasks/cancel", dict(id=key), error=-32002)
    key += "-expires"
    rpc(a, "message/send", dict(message=message), dict(task,id=key), ttlMs=35)
    time.sleep(.08)
    rpc(c, "tasks/get", dict(id=key), error=-32001)
    a("clear")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--external", action="store_true")
    args = parser.parse_args()
    with sessions(args.languages or list(COMMANDS)) as clients:
        for client in clients:
            client("open", store="memory", namespace="tasks")
            replies(client)
            exercise([client], 0)
            print("PASS", client.name, "reply negotiation, task snapshots, ownership, cancellation and expiry", flush=True)
        for backend in ["sqlite"] + (["postgres","redis"] if args.external else []):
            ns = "tasks_" + secrets.token_hex(5)
            for client in clients:
                client("open", store=backend, namespace=ns)
            for index in range(len(clients)):
                exercise(clients, index)
            print("PASS", backend, len(clients), "gateways sharing A2A events", flush=True)

"""Cross-language approvals through embedded public gateways and direct APIs."""
import argparse
import json
import re
import secrets
import time
from urllib.parse import urlencode, urlsplit

from consumer import sessions, COMMANDS, race

SITE = "https://review.example"
PATH = "/api/review/"
VERSION = "2026-07-28"
ARGS = {"name": "<script>no()</script>&", "cost": 20, "qty": 2}
CHECK = dict(action="check", tool="reserve", caller="alice", args=ARGS)


def call(c, path, *, status=200, reviewer=None, form=None, rpc=None, headers=None, **opts):
    fields = {"accept": "application/json, text/event-stream", **(headers or {})}
    if reviewer:
        fields["x-reviewer"] = reviewer
    body = None
    if form is not None:
        body = urlencode(form)
        fields["content-type"] = "application/x-www-form-urlencoded"
    if rpc is not None:
        fields["content-type"] = "application/json"
        body = json.dumps(rpc)
    res = c("approval", action="http", method="POST" if body is not None else "GET", path=path,
            headers=fields, body=body, **opts)
    assert res["status"] == status, (c.name, path[:16], res["status"], res["body"][:240])
    if path.startswith(PATH) and status == 200:
        assert "no-store" in res["headers"]["cache-control"]
    return res["body"]


def tool(c, args=ARGS, *, user="alice", modern=False, code=None, **extra):
    params = dict(name="reserve", arguments=args, **extra)
    headers = {"authorization": "Bearer " + user}
    if modern:
        params["_meta"] = {"io.modelcontextprotocol/protocolVersion": VERSION,
                           "io.modelcontextprotocol/clientCapabilities": {"elicitation": {"form": {}}}}
        headers.update({"mcp-method": "tools/call", "mcp-name": "reserve", "mcp-protocol-version": VERSION})
    raw = call(c, "/api/mcp", headers=headers, rpc=dict(jsonrpc="2.0", id=3, method="tools/call", params=params))
    doc = json.loads(raw)
    if code is not None:
        assert doc.get("error", {}).get("code") == code, (c.name, code, doc)
    else:
        assert "result" in doc, (c.name, doc)
        return doc["result"]


def pending(result, channel="link"):
    assert result.get("isError") is True, result
    notice = result["structuredContent"]["approval"]
    assert notice == dict(id=notice["id"], url=SITE + PATH + notice["id"], tool="reserve",
                          status="pending", channel=channel), notice
    return PATH + notice["id"]


def token(html):
    match = re.search(r'name="csrf" value="([a-zA-Z0-9_-]+)"', html)
    assert match, html[:180]
    return match[1]


def web(c, next_client):
    path = pending(tool(c))
    assert pending(tool(c)) == path
    assert pending(tool(c, user="bob")) != path
    assert not c("get", key="effects")
    call(c, path, status=401)
    call(c, path, reviewer="outside", status=403)
    call(c, path, reviewer="alice", status=403)
    call(c, path, reviewer="admin")
    call(c, path.replace(PATH, PATH + "extra/"), reviewer="manager", status=404)
    page = call(c, path, reviewer="manager")
    assert "Hold &lt;one&gt; loaf." in page and "<script>" not in page and "&lt;script&gt;" in page
    csrf = token(page)
    call(c, path, noSession=True, form={"decision": "approve"}, status=401)
    call(c, path, reviewer="manager", form={"decision": "approve"}, status=403)
    call(c, path, reviewer="manager", form={"csrf": csrf, "decision": "other"}, status=400)
    form = {"csrf": csrf, "decision": "approve"}
    assert "granted" in call(next_client, path, reviewer="manager", form=form)
    call(c, path, reviewer="manager", form=form, status=403)
    assert not c("get", key="effects")
    out = tool(next_client)
    assert out["structuredContent"]["executed"] == 1
    assert pending(tool(c)) != path
    denied = pending(tool(c, {"id": "no"}))
    csrf = token(call(next_client, denied, reviewer="manager"))
    call(c, denied, reviewer="manager", form=dict(csrf=csrf, decision="deny"))
    assert tool(next_client, {"id": "no"})["structuredContent"]["approval"]["status"] == "denied"
    assert c("get", key="effects") == 1
    pending(tool(c, {"channel": True}), "host")
    first = tool(c, {}, modern=True)
    assert first["resultType"] == "input_required", first
    info = first["inputRequests"]["approval"]
    assert info["method"] == "elicitation/create" and info["params"]["mode"] == "form"
    path = urlsplit(re.search(r"https://review\.example/api/review/[\w-]+", info["params"]["message"])[0]).path
    state = first["requestState"]
    accepted = {"approval": {"action": "accept", "content": {"decision": "approve"}}}
    retry = tool(next_client, {}, modern=True, requestState=state, inputResponses=accepted)
    assert retry["resultType"] == "input_required" and retry["requestState"] != state
    tool(c, {}, modern=True, requestState=state, code=-32602)
    tool(c, {"other": 1}, modern=True, requestState=retry["requestState"], code=-32602)
    state = tool(c, {}, modern=True)["requestState"]
    tool(next_client, {}, modern=True, user="bob", requestState=state, code=-32602)
    decline = tool(c, {}, modern=True, inputResponses={"approval": {"action": "decline"}})
    assert decline["isError"] and c("get", key="effects") == 1
    state = tool(c, {}, modern=True)["requestState"]
    form["csrf"] = token(call(c, path, reviewer="manager"))
    call(next_client, path, reviewer="manager", form=form)
    assert tool(c, {}, modern=True, requestState=state)["structuredContent"]["executed"] == 2
    tool(next_client, {}, modern=True, requestState=state, code=-32602)
    assert next_client("get", key="effects") == 2
    # Consent must bind the parsed argument even when another implementation
    # consumes it or the sender uses another equivalent wire representation.
    path = pending(tool(c, {"quantity": "002"}))
    assert pending(tool(next_client, {"quantity": "2"})) == path
    assert pending(tool(next_client, {"quantity": "3"})) != path
    page = call(next_client, path, reviewer="manager")
    assert "units" in page and "quantity" not in page
    call(c, path, reviewer="manager", form={"csrf": token(page), "decision": "approve"})
    assert pending(tool(next_client, {"quantity": "3"})) != path
    result = tool(next_client, {"quantity": "02"})
    assert result["structuredContent"] == {"executed": 3, "units": 2}, result
    assert pending(tool(c, {"quantity": "2"})) != path
    assert c("get", key="effects") == 3
    c("clear")


def direct(c):
    old = c("approval", **CHECK, revision="old", limit=1)
    new = c("approval", **CHECK, revision="new", limit=1)
    assert new != old
    assert c("approval", action="get", id=old["id"])["status"] == "superseded"
    assert c("approval", action="revoke", id=new["id"])
    assert not c("approval", action="revoke", id=new["id"])
    first = c("approval", **CHECK, independent=True)
    c("approval", action="decide", id=first["id"], decision="approve", reviewer="alice")
    remade = c("approval", **CHECK, independent=True)
    assert remade["kind"] == "pending" and remade["id"] != first["id"]
    c("approval", action="decide", id=remade["id"], decision="approve", reviewer="manager")
    assert c("approval", **CHECK, independent=True) == {"kind": "approved"}
    exp = c("approval", **CHECK, ttlMs=35)
    time.sleep(.07)
    assert not c("approval", action="get", id=exp["id"])
    c("clear")


def interop(clients):
    first = clients[0]
    requested = race(clients, dict(op="approval", **CHECK), 3)
    assert all(row == requested[0] for row in requested), requested
    ident = requested[0]["id"]
    assert len(first("list", key="approval:")) == 1
    winners = race(clients, dict(op="approval", action="decide", id=ident, decision="approve", reviewer="manager"), 3)
    assert sum(row is not None for row in winners) == 1
    results = race(clients, dict(op="approval", **CHECK), 3)
    assert sum(row["kind"] == "approved" for row in results) == 1
    pending_ids = {row["id"] for row in results if row["kind"] == "pending"}
    assert len(pending_ids) == 1 and ident not in pending_ids, pending_ids
    first("clear")


def staggered(clients):
    # A short-lived reservation must not lend its expiry to a longer one.
    # Keep the elapsed time small by varying TTLs between the two workers.
    first=clients[0]
    first("clear")
    checks=[]
    for i,c in enumerate(clients):
        other=clients[(i+1)%len(clients)]
        def request(value, limit, ms, who=f"owner-{i}"):
            return dict(CHECK,caller=who,limit=limit,ttlMs=ms,args={"n":value})
        a=c("approval", **request("a",1,1000))
        assert other("approval",action="revoke",id=a["id"])
        b=c("approval", **request("b",1,10000))
        # With two slots, precisely the short one should expire by itself.
        c("approval", **request("early",2,1000,who=f"pair-{i}"))
        c("approval", **request("late",2,10000,who=f"pair-{i}"))
        checks.append((c,other,b,request))
    time.sleep(1.15)
    for i,(c,other,b,request) in enumerate(checks):
        third=request("c",1,10000)
        assert other("approval",action="get",id=b["id"])["status"]=="pending"
        owner = third["caller"]
        key = "approval-pending:" + owner
        live = c("get",key=key)
        assert sorted(live)==[b["id"]]
        for trial in [third, request("d",2,10000,who=f"pair-{i}")]:
            if trial["limit"]==2:
                added=other("approval", **request("c",2,10000,who=f"pair-{i}"))
                assert added["kind"]=="pending"
            try:
                unexpected=other("approval", **trial)
            except RuntimeError as error:
                assert error.args[0][1]=="approval" and other.process.poll() is None
            else:
                raise AssertionError((c.name,other.name,"exceeded pending cap",trial["limit"],unexpected))
        assert sorted(c("get", key="approval-pending:"+f"pair-{i}")) == sorted([
            added["id"], c("approval", **request("late",2,10000,who=f"pair-{i}"))["id"]])
        # Simulate a 3.12.x numeric record and rebuild from the live
        # approvals. Another principal's records must not fill these slots.
        c("set",key=key,value=1,ttlMs=5000)
        migrated = other("approval", **request("upgrade",2,10000))
        restored=c("get",key=key)
        assert restored[b["id"]]==live[b["id"]] and sorted(restored)==sorted([b["id"],migrated["id"]])
        assert c("approval",action="revoke",id=migrated["id"])
        assert other("approval",action="revoke",id=b["id"])
        assert other("approval", **third)["kind"]=="pending"
    first("clear")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--external", action="store_true")
    opts = parser.parse_args()
    with sessions(opts.languages or list(COMMANDS)) as clients:
        for c in clients:
            c("open", store="memory", namespace="approval")
            direct(c)
            web(c, c)
            interop([c])
            staggered([c])
            print("PASS", c.name, "approval API, tenant, CSRF, channel, MCP, continuation and independent decisions", flush=True)
        for backend in ["sqlite"] + (["postgres", "redis"] if opts.external else []):
            namespace = "approval_" + secrets.token_hex(5)
            for c in clients:
                c("open", store=backend, namespace=namespace)
            for i, c in enumerate(clients):
                web(c, clients[(i+1) % len(clients)])
            interop(clients)
            staggered(clients)
            print("PASS", len(clients), backend, "approval requests, decisions and single consumption", flush=True)

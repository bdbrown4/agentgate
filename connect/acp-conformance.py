"""Exercise the ACP HTTP lifecycle against each package and mixed-language workers.

All clocks and products are fixtures. The merchant and processor use sandbox tokens only.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import secrets
from consumer import COMMANDS, sessions


CART = {"line_items": [{"id": "tea", "quantity": 2, "unit_amount": 0}], "metadata": {"tag": "茶"}}
LEGACY_PAY = {"payment_data": {"handler_id": "sandbox_token", "token": "TEST_TOKEN"}}
PAY = {"payment_data": {"handler_id": "sandbox_token", "instrument": {
    "type": "card", "credential": {"type": "sandbox", "token": "TEST_TOKEN"}}}}
CHECKOUT = "/api/checkout_sessions"
NOW = 1_700_000_000_000


def request(c, tail="", data=None, *, key="new", user="alice", version="2026-04-17",
            raw=None, check=200, code=None, state=None, captures=0, replay=None, dispatches=None, **kw):
    headers = {"content-type": "application/json", "request-id": "shop"}
    if key is not None:
        headers["idempotency-key"] = key
    if version:
        headers["api-version"] = version
    if user:
        headers["authorization"] = "Bearer " + user
    opts = dict(path=CHECKOUT+tail, headers=headers, clock=kw.pop("clock", NOW))
    if data is not None or raw is not None:
        opts.update(method="POST", body=raw if raw is not None else json.dumps(data,ensure_ascii=False))
    else:
        opts["method"] = "GET"
    res = c("acp", **opts, **kw)
    status = res["status"]
    hdr = {k.lower():v for k,v in res["headers"].items()}
    got = json.loads(res["body"])
    assert status in (check if isinstance(check, tuple) else (check,)), (c.name,tail,key,status,got)
    assert not state or got["status"] == state, (c.name,state,got)
    assert not code or got["code"] == code, (c.name,code,got)
    assert captures is None or res["captures"] == captures, (c.name,tail,res)
    if dispatches is not None:
        assert res["dispatches"] == dispatches, (c.name, tail, key, res["dispatches"])
    if replay is not None:
        assert ("idempotent-replayed" in hdr) == replay, (c.name,hdr,got)
    if status == 201:
        assert hdr["idempotency-key"] == key and hdr["request-id"] == "shop", hdr
    if status == 202:
        assert got["links"] == [] and hdr["location"] in json.dumps(got["messages"]), (c.name, got)
        request.approval_location = hdr["location"]
    if status == 409:
        assert "operationId" not in got, (c.name, got)
    if kw.get("repeat"):
        again = res["repeated"]
        assert again["status"] == status and json.loads(again["body"]) == got and again[
            "headers"].get("idempotent-replayed") == "true", again
    request.count += 1
    return got


def start(c, key, **kw):
    return request(c,data=CART,key=key,check=201,state="ready_for_payment",**kw)


def check_recovery_terms(c):
    """Reject conflicting credentials and preserve the buyer during recovery."""
    path = "/" + start(c, "recovery-terms")["id"]
    endpoint = path + "/complete"
    buyer = {"first_name": "Test", "last_name": "Buyer"}
    payment = dict(PAY, buyer=buyer)
    conflicting = dict(PAY["payment_data"], token="DIFFERENT")
    rejected = request(c, endpoint, {"payment_data": conflicting}, check=400, dispatches=0)
    # Rust distinguishes conflicting tokens from missing ones. Keep its
    # published error code while requiring rejection before dispatch in all SDKs.
    assert rejected["code"] == ("invalid_payment_token" if c.name == "rust" else "missing_payment_data")
    for instrument in ({}, None, {"credential": {}}):
        incomplete = dict(LEGACY_PAY["payment_data"], instrument=instrument)
        request(c, endpoint, {"payment_data": incomplete}, check=400,
                code="missing_payment_data", dispatches=0)

    # Lose the receipt after the processor acts. A changed buyer must not
    # claim the pending operation. Reordered fields still name the same buyer.
    request(c, endpoint, payment, behaviors=["commit-then-drop"], check=409,
            captures=1, dispatches=1)
    request(c, endpoint, dict(PAY, buyer={"first_name": "Other"}), key="changed",
            check=400, code="invalid_buyer", dispatches=0)
    pending = request(c, path, state="complete_in_progress")
    assert pending["buyer"] == buyer and "order" not in pending
    reordered = dict(reversed(list(buyer.items())))
    request(c, endpoint, dict(PAY, buyer=reordered), key="reordered",
            check=409, state="complete_in_progress", dispatches=0)
    request(c, endpoint, payment, key="after-expiry", clock=NOW + 86_400_000,
            check=409, state="complete_in_progress", dispatches=0)


def check_expiration(c):
    """A new payment must start before expiry. Preserve a completed order."""
    expires_at = NOW + 86_400_000
    path = "/" + start(c, "just-in-time")["id"] + "/complete"
    paid = request(c, path, PAY, clock=expires_at - 1, state="completed",
                   captures=1, dispatches=1)
    assert request(c, path, {}, key="order", clock=expires_at, dispatches=0) == paid

    for offset in (0, 1):
        path = "/" + start(c, f"deadline-{offset}")["id"]
        request(c, path + "/complete", PAY, clock=expires_at + offset,
                check=409, code="session_expired", dispatches=0, repeat=True)
        request(c, path, state="expired")


def check_restart(c):
    """Simulate worker interruption on either side of provider dispatch."""
    session = start(c, "restart-before-dispatch")
    path = "/" + session["id"]
    session_key = "acp:session:" + session["id"]
    # The worker persisted the transition but did not start a journal entry.
    record = c("get", key=session_key)
    record["session"]["status"] = "complete_in_progress"
    c("set", key=session_key, value=record)
    request(c, path + "/complete", PAY, clock=NOW + 86_400_001,
            check=409, code="session_expired", dispatches=0)
    request(c, path, state="expired")

    path = "/" + start(c, "restart-during-dispatch")["id"]
    before = set(c("list", key=""))
    request(c, path + "/complete", PAY, behaviors=["commit-then-drop"],
            check=409, dispatches=1, captures=1)
    # A cancellation recorded while the operation was running does not prove
    # the processor stopped. Keep the original attempt until reconciliation.
    rows = [(key, c("get", key=key)) for key in set(c("list", key="")) - before]
    [(key, operation)] = [
        (key, row) for key, row in rows
        if isinstance(row, dict) and row.get("tool") == "acp__checkout_complete"
        and row.get("status") == "unknown"
    ]
    c("set", key=key, value=dict(operation, status="cancelled", cancelledFrom="running"))
    for retry in ("check", "check-again"):
        request(c, path + "/complete", PAY, key=retry, check=409,
                state="complete_in_progress", dispatches=0)
        request(c, path, state="complete_in_progress")
    request(c, path + "/cancel", {}, check=409, code="payment_in_progress")

    # A processor can report a partial capture. That is useful accounting
    # evidence, but does not cover the entire basket. Never redeem the token.
    ident = operation["id"]
    terms = c("get", key="payments:engine:terms:" + ident)
    receipt = dict(operationId=ident, principalId=operation["principalId"],
                   status="captured", total=dict(terms["total"], minor=1))
    c("set", key=key, value=dict(operation, status="succeeded"))
    c("set", key="payments:engine:outcome:" + ident, value=dict(receipt=receipt, providerKey=ident))
    incomplete = request(c, path + "/complete", PAY, key="short", check=409,
                         state="complete_in_progress", dispatches=0)
    assert incomplete["messages"][0]["code"] == "intervention_required"
    stored = c("get", key="acp:session:" + path[1:])
    assert not stored.get("redemption") and "order" not in stored["session"]


def checks(c):
    request.count=0
    for opts,want,code in (
        (dict(version=None),400,"api_version_required"),(dict(version="unknown"),400,"unsupported_api_version"),
        (dict(key=None),400,"idempotency_key_required"),(dict(key="k"*256),400,"idempotency_key_invalid"),
        (dict(raw='{"line_items":[{"id":"\\ud800","quantity":1}]}'),400,"invalid_json"),
        (dict(raw='{"line_items":[{"id":"tea","quantity":'+('9'*309)+'}]}'),400,"invalid_json"),
        (dict(raw="null"),400,"invalid_json"),(dict(raw="[]"),400,"invalid_json"),
        (dict(raw='{"line_items":[],"line_items":[]}'),400,"invalid_json"),
        (dict(user=None),401,None),(dict(user="denied"),403,"insufficient_scope"),
    ):
        request(c,data=CART,check=want,code=code,**opts)
    request(c,data={},check=400,code="missing_line_items")
    for bad in ([],[{}],[None],[{"id":"unknown","quantity":1}],[{"ID":"tea","quantity":1}],[{"id":"tea","Quantity":1}],
                *([{"id":"tea","quantity":n}] for n in [0,-1,1.5,True,"1",1001])):
        request(c,data=dict(line_items=bad),check=400,code="invalid_checkout")
    a=start(c,"A/x:claim!",replay=False)
    ident=a["id"]
    p="/"+ident
    assert a["created_at"]==a["updated_at"]=="2023-11-14T22:13:20.000Z"
    assert a["expires_at"]=="2023-11-15T22:13:20.000Z"
    assert a["protocol"]==dict(version="2026-04-17") and a["currency"]=="USD"
    assert a["line_items"]==[dict(id="tea",item=dict(id="tea"),name="Tea",quantity=2,unit_amount=125,
          totals=[dict(type="items_base_amount",display_text="Item(s) total",amount=250),
                  dict(type="total",display_text="Total",amount=250)])],a
    assert a["metadata"]==CART["metadata"] and a["messages"]==a["links"]==[]
    assert a["fulfillment_options"][0]["type"]=="digital" and a["capabilities"]["payment"]["handlers"][0]["id"]=="sandbox_token"
    assert [t["amount"] for t in a["totals"]]==[250,250,100,350]
    assert a["ap2_checkout_jwt"]=="test-"+ident+"-1"
    assert start(c,"A/x:claim!",replay=True)==a
    assert start(c,"A/x:claim!",user="bob")["id"]!=ident
    assert request(c,data=dict(reversed(list(CART.items()))),key="A/x:claim!",check=201,replay=True)==a
    request(c,data={},key="A/x:claim!",check=422,code="idempotency_conflict")
    request(c,data=CART,key="A/x:claim!",user="denied",check=403,code="insufficient_scope")
    assert request(c,p,user="viewer",version="2026-01-16")==a
    request(c,p,user="bob",check=404,code="checkout_session_not_found")
    request(c,p,user="denied",check=403,code="insufficient_scope")
    request(c,p+"/complete",PAY,check=403,user="viewer",code="insufficient_scope")
    request(c,p+"/cancel",{},check=404,user="bob",code="checkout_session_not_found")
    request(c,p+"/extra",{},check=404,code="unknown_endpoint")
    request(c,p+"/extra",check=400,code="invalid_session_id")
    request(c,p+"/complete",{},check=400,code="missing_payment_data")
    request(c,p+"/complete",{"payment_data":{"handler_id":"other","token":"no"}},check=400,code="unsupported_handler")
    for bad in (dict(tokenSession="wrong"),dict(tokenOwner="bob")):
        request(c,p+"/complete",PAY,check=400,code="invalid_payment_token",**bad)
    request(c,p+"/complete",dict(PAY,mandates=dict(checkout="x",payment="y",checkout_jwt="other")),
            check=400,code="checkout_mismatch")
    edit={"line_items":[{"id":"bread","quantity":2}],"buyer":{"name":"A"},"selected_fulfillment_options":["digital"]}
    edited=request(c,p,edit,repeat=True)
    assert edited["buyer"]==edit["buyer"] and edited["messages"][0]["code"]=="price_change"
    assert edited["ap2_checkout_jwt"]=="test-"+ident+"-2" and edited["totals"][-1]["amount"]==1020
    assert request(c,p,{},key="again")["ap2_checkout_jwt"]==edited["ap2_checkout_jwt"]
    buyer = {"email": "customer@example.invalid", "first_name": "Sample", "last_name": "Buyer"}
    paid=request(c,p+"/complete",dict(PAY,buyer=buyer),captures=1,state="completed",tokenSession=ident,repeat=True)
    assert paid["buyer"] == buyer
    legacy = start(c, "legacy-payment")
    request(c, "/"+legacy["id"]+"/complete", LEGACY_PAY, key="legacy", captures=1, state="completed")
    order=paid["order"]
    assert order["checkout_session_id"]==ident and order["status"]=="confirmed" and order["totals"]==edited["totals"]
    assert request(c,p+"/complete",{},key="other")==request(c,p)==paid
    request(c,p+"/cancel",{},check=409,code="session_completed")
    request(c,p,edit,key="closed",check=409,code="session_closed")
    for key in ("cancel-A","cancel-B"):
        sub=start(c,key)
        target="/"+sub["id"]
        gone=request(c,target+"/cancel",{},key="close",state="canceled",repeat=True)
        assert gone["id"]==sub["id"]
        request(c,target+"/complete",PAY,check=409,code="session_canceled")
        request(c,target,{},check=409,code="session_closed")
    check_expiration(c)
    for b,want,status,n in (("fail-before",502,"ready_for_payment",0),
                              ("fail-ambiguous",409,"complete_in_progress",0),
                              ("commit-then-drop",409,"complete_in_progress",1)):
        sub="/"+start(c,b)["id"]
        request(c,sub+"/complete",PAY,behaviors=[b],check=want,captures=n)
        request(c,sub,state=status)
        if want==409:
            # A different transport key cannot start a second charge while
            # this session's provider outcome is still unresolved.
            request(c,sub+"/complete",PAY,key="retry-lost",check=409,captures=0)
            request(c,sub+"/cancel",{},check=409,code="payment_in_progress")
            request(c,sub,{},check=409,code="payment_in_progress")
    check_recovery_terms(c)
    check_restart(c)
    c("clear")
    return request.count


def interop(clients):
    a=clients[0]
    results=[]
    with ThreadPoolExecutor(max_workers=len(clients)) as pool:
        sent=list(pool.map(lambda c:request(c,data=CART,key="parallel",check=(409,201)),clients))
    assert sum("id" in x for x in sent)>0
    shared=start(a,"parallel",replay=True)
    for x in sent:
        assert x==shared or x.get("code")=="idempotency_in_flight",sent
    p="/"+shared["id"]
    for c in clients:
        assert request(c,p)==shared
        assert start(c,"parallel",replay=True)==shared
    def complete(pair):
        idx,c=pair
        return request(c,p+"/complete",PAY,key=f"worker-{idx}",check=(409,200),captures=None)
    with ThreadPoolExecutor(max_workers=len(clients)) as pool:
        results=list(pool.map(complete,enumerate(clients)))
    paid=request(a,p,state="completed")
    assert all(x==paid or x.get("code")=="payment_in_progress" for x in results),results
    # A completed session can return its receipt without a new payment token.
    # Sandbox credentials are process-local, so issue a fresh key for each
    # token-bearing retry and use identical empty bodies for shared replay.
    for idx,c in enumerate(clients):
        assert request(c,p+"/complete",{},key="repeat",replay=idx>0)==paid
        assert request(c,p+"/complete",PAY,key=f"new-token-{idx}")==paid
    p="/"+start(a,"pending")["id"]
    pending=request(clients[-1],p+"/complete",PAY,approvals=True,state="pending_approval",check=202)
    ident=request.approval_location.split("/")[-1]
    clients[len(clients)//2]("approval",action="decide",id=ident,decision="approve",reviewer="admin")
    done=request(a,p+"/complete",PAY,approvals=True,state="completed",captures=1)
    assert request(clients[-1],p)==done
    a("clear")


if __name__ == "__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("languages",nargs="*")
    parser.add_argument("--external",action="store_true")
    opts=parser.parse_args()
    with sessions(opts.languages or list(COMMANDS)) as clients:
        for c in clients:
            c("open",store="memory",namespace="checkout")
            print("PASS",c.name,checks(c),"checkout lifecycle requests",flush=True)
        for backend in ["sqlite"]+(["redis","postgres"] if opts.external else []):
            for_open="checkout_"+secrets.token_hex(6)
            for c in clients:
                c("open",store=backend,namespace=for_open)
            interop(clients)
            print("PASS",len(clients),backend,"concurrent creation, completion and approval",flush=True)

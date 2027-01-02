"""Compare real budget state, exact totals, replay, recovery and consent. Sandbox adapters only."""
import argparse
from contextlib import closing
import sqlite3
import hashlib
import json
import secrets
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote

from consumer import COMMANDS, sessions, race

USD = dict(code="USD", decimals=2)
LIMITS = [dict(currency="USD", decimals=2, perWindow=450, perOperation=350),
          dict(currency="JPY", decimals=0, perWindow=0)]


def money(n=250, fmt=USD):
    return dict(minor=n, format=fmt)


def terms(n=250):
    return dict(merchant="Café 🥐", action="cart:pay", currency="USD", total=money(n),
                items=[dict(id="茶", quantity=1, unit=money(n))])


def canonical(v):
    return json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def exact(c):
    values, expected = [], []

    def sample(case, outcome=None):
        values.append(case)
        expected.append({"invalid": True} if outcome is None else outcome)

    def representation(n, fmt=USD):
        scale = fmt["decimals"]
        digits = str(n).zfill(scale + 1)
        value = digits[:-scale] + "." + digits[-scale:] if scale else digits
        display = value + " " + fmt["code"]
        if net := fmt.get("network"):
            display += " (" + net + ")"
        return dict(value=money(n, fmt), display=display, terms=dict(minor=n, **fmt))

    for fmt in (USD, dict(code="KWD", decimals=3), dict(code="JPY", decimals=0),
                dict(code="USDC", decimals=6, network="eip155:8453"), dict(code="TOK", decimals=18)):
        for n in (0, 1, 10, 1234, 2**53-1):
            rep = representation(n, fmt)
            sample(dict(text=" 00"+rep["display"].split()[0]+" ", format=fmt), rep)
            sample(dict(amount=money(n,fmt),zero=True), rep)
        for text in ("1e2","", " -0","-1", "+1", "0.",".55","1.0.0", "3,000", "9999999999999999999", "0." + "1"*(fmt["decimals"]+1)):
            sample(dict(text=text, format=fmt))
    for fmt in (None, {},dict(code="uSD",decimals=2),dict(code="U",decimals=0),dict(code="1USD",decimals=2),
                dict(code="USD",decimals=-1),dict(code="USD",decimals=19),dict(code="USD",decimals=0.2),
                dict(code="USD",decimals=True),dict(USD, network=":bad"),dict(USD,network=[]),dict(USD,network="")):
        sample(dict(amount=money(1,fmt)))
    for n in [None,"1",True,-1,0,0.01,2**53]:
        sample(dict(amount=money(n)))
    sample(dict(amount=money(),cap=249))
    sample(dict(amount=money(),cap=250),representation(250))
    sample(dict(amount=money(),add=money(30)),representation(280))
    for mismatched in [money(2,dict(USD,network="card")),money(2,dict(USD,decimals=3)),money(1,dict(USD,code="GBP")),money(2**53-1)]:
        sample(dict(amount=money(), add=mismatched))
    sample(dict(scopes=["*", "payments:*", "payments:quote", "payments:authorize"]),["authorize","quote"])
    sample(dict(scopes=["payments:pay","payments:read","payments:cancel","payments:capture","payments:refund"]),
           ["cancel","capture","pay","quote","read","refund"])
    for t in (terms(),dict(terms(),method="demo"),dict(terms(),metadata={"revision":"2","line":"3"}),
              dict(terms(300),expiresAt="2027-03-01T12:00:00Z")):
        flat = lambda x: dict(minor=x["minor"], **x["format"])
        data = dict(dict(expiresAt=None,method=None,metadata={}),**t)
        data.update(total=flat(t["total"]), items=[dict(item,unit=flat(item["unit"])) for item in t["items"]])
        sample(dict(terms=t), hashlib.sha256(canonical(data).encode()).hexdigest())
    result = c("money",values=values)
    assert len(result) == len(values)
    for case, actual, want in zip(values, result, expected):
        assert actual == want, (c.name,case,actual,want)
    return len(values)


def validate_limits(c):
    usd = dict(currency="USD", decimals=2)
    good = [[], [usd], LIMITS, [dict(usd, perOperation=0, perWindow=0, windowSeconds=60)]]
    bad = [[usd, usd], [dict(currency="USD")], [dict(decimals=2)]]
    for params in (
        dict(currency="usd"), dict(decimals=19), dict(decimals=True), dict(per_window=1),
        dict(perwindow=1), dict(perOperation=None), dict(perWindow=None), dict(perWindow=-1),
        dict(perWindow=2**53), dict(perOperation=0.2), dict(windowSeconds=None),
        dict(windowSeconds=0), dict(windowSeconds=-1), dict(windowSeconds=9_000_000_001),
        dict(perOperation="10"),
    ):
        bad.append([dict(usd, **params)])
    for cases, expected in [(good,"valid"), (bad,"invalid")]:
        for limits in cases:
            got = c("money", action="validateLimits", limits=limits)
            assert got == expected, (c.name, limits, got, expected)
    return len(good)+len(bad)


def hold(ident, n=250, principal="alice"):
    return dict(id=ident,operationId="order:"+ident,amount=money(n),principalId=principal)


def budget(clients):
    def op(action, k=0, **params):
        return clients[k%len(clients)]("money",limits=LIMITS,action=action,**params)
    def total(n,k=0):
        got = op("total",k,currency="USD")
        assert got == dict(total=n,remaining=money(450-n)),got
    total(0)
    a = op("reserve",hold=hold("a"))
    assert a["state"]=="held" and a["expiresAt"] > a["createdAt"]
    assert a == op("reserve",1,hold=hold("a"))
    for values in [hold("a",251),hold("a",250,"bob"),dict(hold("a"),operationId="other"),hold("x",351),
                   dict(hold("xx"),amount=money(1,dict(USD,code="EUR"))),dict(hold("xz"),amount=money(1,dict(USD,decimals=4))),
                   dict(hold("xy"),amount=money(1,dict(code="JPY",decimals=0))),hold("b")]:
        assert op("reserve",2,hold=values) == "limited", values
    total(250,2)
    assert op("settle",3,id="a")["state"]=="settled"
    assert op("release",4,id="a")=="transition"
    assert op("reserve",3,hold=hold("c",200))["state"]=="held"
    total(450,4)
    assert op("release",4,id="c")["state"]=="released"
    assert op("settle",3,id="c")=="transition"
    total(250)
    assert op("total",1,currency="JPY")==dict(total=0,remaining=money(0,dict(code="JPY",decimals=0)))
    for c in clients:
        assert c("get",key="payments:budget:reservation:a")["settledAt"]
        assert c("get",key="payments:budget:reservation:c")["state"]=="released"
    clients[0]("clear")
    # Distinct reservations under one shared currency cap, never a separate cap per worker.
    with ThreadPoolExecutor(max_workers=len(clients)) as pool:
        rows=list(pool.map(lambda k:op("reserve",k,hold=hold("hold"+str(k))),range(len(clients))))
    winners = [r for r in rows if r!="limited"]
    assert len(winners)<=1, rows
    total(len(winners)*250)
    clients[0]("clear")


def operation(caller, key, tenant=None):
    owner=hashlib.sha256(canonical(["agentgate.payments.v2",caller,tenant]).encode()).hexdigest()[:16]
    return "pay2:"+owner+":"+quote(key,safe="!'()*~")


def pay(key="o /?#%+茶",n=250,caller="alice",**params):
    t=terms(n)
    del t["currency"]
    t.update(params)
    t.update(idempotencyKey=key,tool="buy")
    return dict(action="pay",caller=caller,input=t)


def http(path,body=None,caller="alice",raw=None):
    headers={"content-type":"application/json","accept":"application/json, text/event-stream"}
    if caller:
        headers["authorization"]="Bearer "+caller
    request=dict(action="http",path="/api/"+path,headers=headers,method="GET")
    if body is not None or raw is not None:
        request.update(method="POST",body=raw if raw is not None else canonical(body))
    return request


def mcp(key,caller="alice",quantity=2):
    return http("mcp",dict(jsonrpc="2.0",id=7,method="tools/call",params=dict(
        name="payments__pay",arguments=dict(item="茶",quantity=quantity,idempotencyKey=key))),caller)


def run(c,steps,**args):
    return c("payments",steps=steps,limits=LIMITS,**args)


def engine(c):
    count=0
    p = pay()
    key=p["input"]["idempotencyKey"]
    ident=operation("alice",key)
    recover=dict(action="reconcile")
    grant=dict(action="decide",decision="approve")

    def case(steps,results,n,spent,dispatch=None,**params):
        nonlocal count
        count+=len(steps)
        c("clear")
        out=run(c,steps,**params)
        rows=out["steps"]
        assert [r["result"] if isinstance(r,dict) else r for r in rows]==results,(c.name,results,out)
        assert out["captures"]==n and out["total"]==spent,(c.name,out)
        assert len(out["dispatches"])==(dispatch if dispatch is not None else n),(c.name,out)
        for row in rows:
            if not isinstance(row,dict):
                continue
            if row["result"]=="needs-approval":
                assert len(row["fingerprint"])==64 and row["approvalUrl"].endswith("/consent/"+row["approvalId"])
            if receipt:=row.get("receipt"):
                assert receipt["status"]=="captured" and receipt["supportReference"]==receipt["operationId"]
                assert receipt["principalId"] in ("bob","alice") and receipt["payee"]=="Café 🥐" and receipt["at"]
        return rows

    r=case([p,p,pay(n=50),recover],["paid","already-paid","declined","succeeded"],1,250)
    assert r[0]==dict(r[1],result="paid") and r[0]["receipt"]["operationId"]==ident
    assert r[0]["receipt"]["providerReference"]=="sbx_1"
    assert c("get",key="payments:engine:terms:"+ident)["method"]=="sandbox"
    assert c("get",key="payments:engine:outcome:"+ident)["providerKey"]==ident
    # A reconciled refund or failure must survive an archive that missed
    # the last write. A merchant can also record a refund before the gateway.
    outcome_key = "payments:engine:outcome:" + ident
    outcome = c("get", key=outcome_key)
    for durable, archived, expected in (
        ("refunded", "captured", "refunded"),
        ("failed", "captured", "failed"),
        ("captured", "refunded", "refunded"),
        ("captured", "failed", "failed"),
        ("captured", "unknown", "needs-reconcile"),
        ("captured", "unrecognized", "needs-reconcile"),
        ("authorized", "captured", "authorized"),
        ("captured", "authorized", "captured"),
    ):
        c("set", key=outcome_key, value=dict(outcome, receipt=dict(outcome["receipt"], status=durable)))
        replay = run(c, [p], archive=dict(outcome["receipt"], status=archived))
        step = replay["steps"][0]
        status = step.get("receipt", {}).get("status", step["result"])
        assert status == expected and not replay["dispatches"], (c.name, durable, archived, replay)
        count += 1

    # Never construct a settled receipt or release the hold from evidence
    # for a different denomination, asset network or purchase amount.
    for state, amount in (
        ("captured", money(1, dict(code="JPY", decimals=0))),
        ("authorized", money(250, dict(USD, decimals=3))),
        ("captured", money(250, dict(USD, network="eip155:1"))),
        ("captured", money(251)),
        ("authorized", money(0)),
        ("failed", money(250, dict(USD, code="EUR"))),
        ("refunded", money(250, dict(USD, code="EUR"))),
    ):
        proof = dict(state=state, amount=amount)
        r = case([p, recover, p], ["needs-reconcile", "still-unknown", "needs-reconcile"],
                 1, 250, behaviors=["commit-then-drop"], evidence=proof)
        assert c("get", key=outcome_key) is None and "receipt" not in r[1]
        r = case([p, recover, p], ["paid", "still-unknown", "already-paid"], 1, 250, evidence=proof)
        assert r[0]["receipt"] == r[2]["receipt"]
    for proof in (dict(state="captured"), dict(state="captured", amount=money())):
        case([p, recover, p], ["needs-reconcile", "succeeded", "already-paid"],
             1, 250, behaviors=["commit-then-drop"], evidence=proof)

    partial = case([p, recover, p], ["needs-reconcile", "succeeded", "already-paid"],
                   1, 250, behaviors=["commit-then-drop"], evidence=dict(state="captured", amount=money(1)))
    assert partial[1]["receipt"]["total"] == partial[2]["receipt"]["total"] == money(1)

    # Exercise failed writes and lost acknowledgements on both sides of the
    # provider boundary. The same key must never dispatch twice, including
    # when the sandbox has committed but the engine is missing its receipt.
    # A lost acknowledgement of the live index must leave room in the window
    # for a new purchase as well as a retry of the interrupted one.
    for retry in (p, pay(key="unrelated")):
        case([p, retry], ["storage-error", "paid"], 1, 250, fault="budget-index")
    # A hold with the same ID is not proof this attempt ever reserved funds.
    c("clear")
    conflict = dict(hold(ident + ":1", principal="bob"), operationId=ident)
    existing = c("money", limits=LIMITS, action="reserve", hold=conflict)
    before = run(c, [p], fault="terms")
    assert before["steps"] == ["storage-error"] and before["total"] == 250, (c.name, before)
    assert c("get", key="payments:budget:reservation:" + conflict["id"]) == existing
    count += 1
    for after in (False, True):
        case([p,p,p], ["storage-error","paid","already-paid"], 1,250, fault="terms",afterWrite=after)
        for point in ("reference", "outcome"):
            case([p,p,recover,p], ["paid","already-paid","succeeded","already-paid"],
                 1,250,fault=point,afterWrite=after)
            case([p,p,recover,p], ["needs-reconcile","needs-reconcile","succeeded","already-paid"],
                 1,250,fault=point,afterWrite=after,persistFault=True)
    case([p,pay(key="2"),pay(key="3",n=200)],["paid","declined","paid"],2,450)
    r=case([p,pay(caller="bob",n=100)],["paid","paid"],2,350)
    assert r[0]["receipt"]["operationId"]!=r[1]["receipt"]["operationId"]
    case([pay(n=351)],["declined"],0,0)
    case([p,p,pay(key="2")],["failed","failed","paid"],1,250,2,behaviors=["fail-before"])
    case([p,p,recover,p],["needs-reconcile","needs-reconcile","succeeded","already-paid"],1,250,
         behaviors=["commit-then-drop"])
    case([p,p,recover],["needs-reconcile","needs-reconcile","still-unknown"],0,250,1,behaviors=["fail-ambiguous"])
    case([p],["declined"],0,0,rule=dict(effect="deny",tool="buy"))
    case([p],["declined"],0,0,rule=dict(effect="ask",tool="buy"))
    case([p,pay(key="2",n=100)],["paid","declined"],1,250,rule=dict(effect="allow",tool="buy",maxUses=1))
    case([p,grant,p,p,pay(key="new",n=150)],
         ["needs-approval","granted","paid","already-paid","needs-approval"],1,250,approvals=True)
    case([p,dict(grant,decision="deny"),p],["needs-approval","denied","declined"],0,0,approvals=True)
    # A stale decision for a different total cannot authorize even one charge.
    case([p,grant,pay(n=101)],["needs-approval","granted","declined"],0,0,approvals=True)
    case([dict(recover,id="missing")],["still-unknown"],0,0)

    c("clear")
    buy=dict(item="茶",quantity=2,idempotencyKey=key,amount=money(1))
    receipt="payments/receipts/"+quote(ident,safe="")
    q="payments/quote?item=%E8%8C%B6&quantity="
    requests=[
        (http(q+"2",caller="viewer"),200),(http(q+"1",caller="buyer"),403),
        (http(q+"0"),400),(http(q+"0.5"),400),(http(q+"1001"),400),
        (http("payments/quote"),400),(http("payments/quote?item=unknown"),400),
        (http("payments/pay",buy,"viewer"),403),(http("payments/pay",buy,None),403),
        (http("payments/pay",raw="{"),400),(http("payments/pay",raw="null"),400),
        (http("payments/pay",dict(buy,idempotencyKey=True)),400),(http("payments/pay",dict(buy,method="other")),400),
        (http("payments/pay",dict(buy,quantity=0)),400),(http("payments/pay",buy),200),
        (mcp(key),200),(http(receipt),200),(http(receipt,caller="bob"),403),
        (http("payments/reconcile",dict(operationId=ident),"bob"),403),
        (http("payments/reconcile",dict(operationId=ident)),200),
        (http("payments/reconcile",dict(operationId="missing")),404),
        (http("payments/reconcile",{}),400),(http("payments/pay",dict(buy,quantity=1)),403),
        (dict(http(receipt),rawTarget=True),200),
        (mcp("second",quantity=1),200),(http("payments/pay",dict(buy,idempotencyKey="second",quantity=1)),200),
    ]
    count+=len(requests)
    out=run(c,[x[0] for x in requests])
    for (req,status),r in zip(requests,out["steps"],strict=True):
        assert r["status"]==status,(c.name,req,status,r)
        assert "principalId" not in canonical(r["body"]),(c.name,req,r)
    assert out["captures"]==2 and out["total"]==375 and len(out["dispatches"])==2,out
    answers=[r["body"] for r in out["steps"]]
    assert answers[0]==dict(item="茶",quantity=2,unit=money(125),total=money(),action="preview",revision="v7")
    assert answers[14]["result"]=="paid" and answers[14]["receipt"]["total"]==money()
    assert answers[15]["result"]["_meta"]["org.paymentauth/receipt"]==answers[16]==answers[14]["receipt"]
    assert "Already paid" in answers[15]["result"]["content"][0]["text"]
    assert answers[19]["result"]=="succeeded" and answers[25]["result"]=="already-paid"
    assert answers[23]==answers[19]["receipt"],answers[23]
    assert answers[24]["result"]["content"][0]["text"].startswith("Paid:")
    # JSON numbers with equal integral values must authorize the same
    # purchase and replay its receipt. Never coerce booleans or strings.
    c("clear")
    variants = ("2.0", "2e0", "2", "2.5", "true", '"2"', "1001.0", "0", "-1")
    payload = '{"item":"茶","quantity":%s,"idempotencyKey":"spelling"}'
    responses=run(c,[http("payments/pay",raw=payload % n) for n in variants])
    assert [s["status"] for s in responses["steps"]]==[200]*3+[400]*6,(c.name,responses)
    assert [s["body"]["result"] for s in responses["steps"][:3]]==["paid","already-paid","already-paid"]
    assert responses["captures"]==1 and responses["total"]==250 and len(responses["dispatches"])==1
    count+=len(variants)
    for params,want in ((dict(behaviors=["fail-before"]),502),(dict(behaviors=["fail-ambiguous"]),409),
                        (dict(approvals=True),202)):
        c("clear")
        got=run(c,[http("payments/pay",buy)],**params)["steps"][0]
        assert got["status"]==want,(c.name,params,got)
    c("clear")
    return count+3


def recovery(c):
    """Check the actual journal and TTL persisted by each package after a lost write."""
    c("open", store="sqlite", namespace="payment_recovery")
    c("clear")
    purchase = pay()
    ident = operation("alice", purchase["input"]["idempotencyKey"])
    journal = "operations:op:" + ident
    terms = "payments:engine:terms:" + ident

    def expiry():
        with closing(sqlite3.connect(c.folder / "test.sqlite3")) as db:
            [(deadline,)] = db.execute("SELECT expires_at FROM payment_recovery WHERE key = ?", (terms,))
        return deadline

    out = run(c, [purchase], fault="outcome", persistFault=True)
    assert out["captures"] == 1 and out["steps"][0]["result"] == "needs-reconcile", (c.name, out)
    assert expiry() is None, (c.name, "unresolved terms must not expire")
    original = c("get", key=journal)
    assert original["status"] == "unknown" and c("get", key=terms)["providerReference"]

    # A new process has no provider history. It must continue to use the
    # original operation and hold even if the caller cancelled in flight.
    stale = dict(original, status="cancelled", updatedAt="2020-05-01T00:00:00.000Z")
    reconcile = dict(action="reconcile", id=ident)
    for dispatched in (False, True):
        row = dict(stale, cancelledFrom="running") if dispatched else stale
        c("set", key=journal, value=row)
        observed = run(c, [purchase, reconcile])
        expected = "needs-reconcile" if dispatched else "declined"
        assert [s["result"] for s in observed["steps"]] == [expected, "still-unknown"], (c.name, observed)
        assert not observed["dispatches"] and not observed["captures"]
        saved = c("get", key=journal)
        assert saved["status"] == ("unknown" if dispatched else "cancelled"), (c.name, saved)
        assert saved["attempt"] == original["attempt"] and "cancelledFrom" not in saved
        assert expiry() is None

    # Confident success starts the terms retention period, even on recovery.
    for steps, options in (([purchase], {}), ([purchase, reconcile], {"behaviors": ["commit-then-drop"]})):
        c("clear")
        out = run(c, steps, **options)
        assert out["captures"] == 1 and out["steps"][-1]["result"] in ("paid", "succeeded")
        assert expiry() is not None, (c.name, "settled terms should expire")
    c("clear")


def interop(clients):
    p=pay()
    with ThreadPoolExecutor(max_workers=len(clients)) as pool:
        results=list(pool.map(lambda c:run(c,[p]),clients))
    assert sum(r["captures"] for r in results)==1,results
    assert sum(len(r["dispatches"]) for r in results)==1,results
    owner=next(r["steps"][0]["receipt"] for r in results if r["captures"])
    for client in clients:
        out=run(client,[p])
        assert out["total"]==250 and not out["dispatches"] and out["steps"]==[dict(result="already-paid",receipt=owner)],(client.name,out)
    clients[0]("clear")
    # Consent can be issued, approved and consumed by distinct processes.
    pending=run(clients[0],[p],approvals=True)["steps"][0]
    assert pending["result"]=="needs-approval",pending
    clients[-1]("approval",action="decide",id=pending["approvalId"],decision="approve",reviewer="alice")
    refused=run(clients[len(clients)//2],[p],approvals=True)
    assert refused["captures"]==0 and not refused["dispatches"] and refused["steps"][0]["result"]=="needs-approval",refused
    clients[-1]("approval",action="decide",id=refused["steps"][0]["approvalId"],decision="approve",reviewer="admin")
    done=run(clients[len(clients)//2],[p],approvals=True)
    assert done["captures"]==1 and done["steps"][0]["result"]=="paid",done
    clients[0]("clear")
    # Rotate claim ownership between languages on the same real backend.
    for i,first in enumerate(clients):
        peer=clients[(i+1)%len(clients)]
        for after in (True, False):
            lost=run(first,[p],fault="terms",afterWrite=after)
            assert lost["steps"]==["storage-error"] and not lost["dispatches"]
            second=run(peer,[p,p])
            assert [s["result"] for s in second["steps"]]==["paid","already-paid"],(first.name,peer.name,second)
            assert second["captures"]==len(second["dispatches"])==1 and second["total"]==250
            first("clear")
            # After dispatch only the same sandbox provider can confirm
            # the outcome. Other workers must never try a new payment.
            out=run(first,[p],fault="outcome",afterWrite=after,persistFault=True)
            assert out["captures"]==1 and out["steps"][0]["result"]=="needs-reconcile",out
            other=run(peer,[p])
            assert other["steps"][0]["result"]=="needs-reconcile" and not other["dispatches"]
            assert first("get",key="operations:op:"+out["steps"][0]["operationId"])["status"]=="unknown"
            first("clear")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages",nargs="*")
    parser.add_argument("--external",action="store_true")
    opts=parser.parse_args()
    with sessions(opts.languages or list(COMMANDS)) as clients:
        for c in clients:
            c("open",store="memory",namespace="sandbox")
            n=exact(c)
            print("PASS",c.name,validate_limits(c),"spend limit configurations",flush=True)
            budget([c])
            print("PASS", c.name, engine(c), "dispatch and surface checks",flush=True)
            print("PASS",c.name,n,"money, identity and terms vectors, budget transitions",flush=True)
            recovery(c)
            print("PASS", c.name, "payment recovery and evidence retention", flush=True)
        for backend in ["sqlite"] + (["postgres","redis"] if opts.external else []):
            name="sandbox_"+secrets.token_hex(6)
            for c in clients:
                c("open",store=backend,namespace=name)
            budget(clients)
            interop(clients)
            print("PASS",len(clients),backend,"shared reservations and retention",flush=True)

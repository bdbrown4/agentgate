"""MPP draft transport compatibility with a simulated payment method.

Use independent credentials to check the challenge echo, race workers against
one shared journal, exchange HTTP and MCP responses and move a delivery claim.
Tests run entirely on loopback and never settle money.
"""
import argparse
from base64 import urlsafe_b64decode, urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import hmac
import json
import secrets
import time

from consumer import COMMANDS, sessions, race

NOW = 1760000000000
TERMS = {"thing":"report", "state":[0.29,1e-7,False,None,{"a":"café","b":"🎉"}]}
PRICE = dict(minor=175,format=dict(code="USD",decimals=2))
AUTH = "Payment-Authorization"
CRED = "org.paymentauth/credential"
RECEIPT = "org.paymentauth/receipt"


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",",":"))


def encode(value):
    return urlsafe_b64encode(value if isinstance(value,bytes) else compact(value).encode()).decode().rstrip("=")


def decode(value):
    return json.loads(urlsafe_b64decode(value+"==="))


def signature(value, secret):
    return hmac.new(secret.encode(),value.encode(),sha256).digest()


def sign(raw):
    proof=encode(signature(raw["id"],"local-sandbox-only"))
    return encode(dict(challenge=raw,payload=dict(proof=proof)))


def paid(query="base",token=None,*,owner=None,verb="GET",body=None,**kwargs):
    headers={}
    if owner:
        headers["authorization"]="Bearer "+owner
    if token:
        headers["payment-authorization" if owner else "authorization"]="Payment "+token
    if body:
        headers["content-type"]="application/json"
    return dict(op="mpp",action="http",method=verb,verb=verb,path="/api/report?q="+query,headers=headers,
        body=body,auth=owner is not None,clock=NOW,**kwargs)


def rpc(query="base",token=None,*,owner=None,misplaced=False,**kwargs):
    headers={"content-type":"application/json","accept":"application/json, text/event-stream"}
    if owner: headers["authorization"]="Bearer "+owner
    params=dict(name="paid_report",arguments={"q":query})
    if token:
        if misplaced: params["arguments"]["credential"]=token
        else: params["_meta"]={CRED:token}
    return dict(op="mpp",action="http",method="POST",path="/api/mcp",headers=headers,
        body=compact(dict(jsonrpc="2.0",id=1,method="tools/call",params=params)),clock=NOW,auth=owner is not None,**kwargs)


def process(client,req):
    result=client(**req)
    assert not result.get("refused"), (client.name,req["path"],result.get("code"))
    assert "private provider error" not in result["body"] and "secret" not in result["body"]
    return result,json.loads(result["body"])


def challenge(client,req,*,expected_query=None):
    result,body=process(client,req)
    if req["path"]=="/api/mcp":
        assert result["status"]==200 and body["error"]["code"]==-32042,(client.name,body)
        data=body["error"]["data"]
    else:
        assert result["status"]==402 and body["error"]=="payment_required" and body["status"]==402,(client.name,body)
        assert result["headers"]["www-authenticate"]==body["challenge"]
        assert "no-store" in result["headers"]["cache-control"]
        data=body
    assert data["amount"]==PRICE and data["method"]=="sandbox"
    assert result["deliveries"]==result["verifies"]==0
    raw=data["challenge"]
    c=client("mpp",action="parse",value=raw)
    assert c["realm"]=="review.example" and c["intent"]=="charge" and c["method"]=="sandbox"
    assert c["expires"]=="2025-10-09T08:58:20.000Z",c["expires"]
    signed="|".join(["mpp1"]+[c[k] for k in ["realm","method","intent","request","expires","digest","opaque"]]
                     +([AUTH] if c.get("header") else []))
    assert signature(signed,"fixture-mpp-key").hex()[:32]==c["id"]
    assert decode(c["opaque"])["nonce"]
    terms=decode(c["request"])
    assert terms["amount"]==dict(currency="USD",decimals=2,minor=175)
    assert ("agAccount" in terms)==req["auth"] and "alice" not in compact(terms)
    assert c.get("header")== (AUTH if req["auth"] and req["path"]!="/api/mcp" else None)
    if req["path"]=="/api/mcp":
        args=json.loads(req["body"])["params"]["arguments"]
        canonical=json.dumps(args,sort_keys=True,separators=(",",":"),ensure_ascii=False).encode()
        assert terms["tool"]=="paid_report" and "arguments" not in terms
        assert terms["argumentsHash"]==encode(sha256(canonical).digest())
    elif req.get("custom"):
        assert terms["edition"]==req["custom"]
    else:
        if expected_query is None:
            expected_query="?"+req["path"].split("?",1)[1]
        assert terms["path"]=="/api/report" and terms["query"]==expected_query,(client.name,terms["query"],expected_query)
        if req["body"]:
            assert terms["bodyHash"]==encode(sha256(req["body"].encode()).digest()) and "body" not in terms
    token=client("mpp",action="authorize",value=raw)
    assert decode(token)["payload"]==decode(sign(c))["payload"]
    return c,token


def check(client):
    client("open",store="memory",namespace="local")
    count=client.calls
    def call(action,value=None,*,refused=False,**kw):
        result=client("mpp",**dict({"clock":NOW},action=action,value=value,**kw))
        assert (isinstance(result,dict) and bool(result.get("refused")))==refused,(client.name,action,client.calls,result if refused else "")
        return result
    assert call("constants")==["draft-httpauth-payment-01","draft-payment-transport-mcp-00",dict(name="sandbox",versions=["1"],simulated=True)]
    opts=dict(opaque=encode({"order":"A-1"}),description='Price "test" \\ order, one',header=AUTH)
    c=call("issue",TERMS,options=opts)
    assert decode(c["request"])==TERMS
    assert urlsafe_b64decode(c["request"]+"===")==compact(dict(state=TERMS["state"],thing="report")).replace("1e-07","1e-7").encode()
    assert c["digest"]=="sha-256="+encode(sha256(urlsafe_b64decode(c["request"]+"===")).digest())
    raw=call("serialize",c)
    assert call("parse",raw)==c
    for bad in ("",raw+", ID=\"value\"",raw+",",raw.replace("method=","junk method="),
                raw.replace("Payment ","Other "),raw.replace(AUTH,"Other"),raw+"\nInjected: ok",'Payment realm="a"'):
        call("parse",bad,refused=True)
    call("serialize",dict(c,description="hi\r\n"),refused=True)
    token=call("authorize",raw)
    assert call("decode","Payment "+token)==decode(token)
    for bad in ("garbage","",encode({}),encode(dict(challenge=raw,payload=[])),
                encode(b'{"challenge":"m","payload":{},"payload":{}}')):
        call("decode",bad,refused=True)
    for name in ("id","method","intent","digest","request","expires","opaque","realm","header"):
        changed=dict(c)
        if name=="header":del changed[name]
        else:changed[name]="other"
        call("verify",sign(changed),request=TERMS,refused=True)
    call("verify",token,request={},refused=True)
    call("verify",token,request=TERMS,paymentMethod="other",refused=True)
    call("verify",token,request=TERMS,clock=NOW+301000,refused=True)
    v=call("verify",token,request=TERMS)
    assert v["claim"] and v["receipt"]["reference"]=="mpp_sbx_"+c["id"][:16]
    assert call("renew",v,clock=NOW+24000)
    call("verify",token,clock=NOW+40000,request=TERMS,refused=True)
    fresh=call("verify",token,clock=NOW+56000,request=TERMS)
    assert fresh["recovered"] and fresh["claim"]!=v["claim"] and v["receipt"]==fresh["receipt"]
    assert not call("renew",v)
    assert not call("record",v,delivered={"lost":1})
    assert call("fail",fresh,state="failed")
    recovered=call("verify",token,request=TERMS,clock=NOW+57000)
    assert call("record",recovered,delivered={"ready":True})
    assert not call("record",recovered,delivered={}) and not call("fail",recovered)
    assert call("verify",token,request=TERMS)["receipt"]==v["receipt"]
    assert call("outcome",c["id"])["delivered"]=={"ready":True}
    client("delete",key="mpp:payload:"+c["id"])
    call("verify",token,request=TERMS,refused=True)

    for fn in (paid,rpc):
        mode="http" if fn is paid else "mcp"
        for owner in (None,"alice"):
            base=fn(mode,owner=owner)
            ch,t=challenge(client,base)
            assert ch["id"]!=challenge(client,base)[0]["id"]
            if owner:
                _,bad=process(client,fn(mode,t,owner="bob"))
                assert bad["error"]== "request_mismatch" if fn is paid else bad["error"]["code"]==-32043
            for wrong in ("!",encode(dict(challenge="bad",payload={})),encode(dict(decode(t),payload={"proof":"x"}))):
                result,fail=process(client,fn(mode,wrong,owner=owner))
                assert result["deliveries"]==0 and (result["status"]==402 if fn is paid else fail["error"]["code"]==-32043)
            if fn is rpc:challenge(client,fn(mode,t,misplaced=True,owner=owner))
            sent=fn(mode,sign(ch),owner=owner)
            first,reply=process(client,sent)
            assert first["deliveries"]==first["verifies"]==1,(client.name,mode,owner,reply)
            again,repeat=process(client,fn(mode,t,owner=owner))
            assert repeat==reply and again["deliveries"]==again["verifies"]==0
            if fn is paid:
                assert first["status"]==201 and reply==dict(source="report",id=ch["id"])
                assert first["headers"]["x-report"]=="ready"
                assert first["headers"]["payment-receipt"]==again["headers"]["payment-receipt"]
                assert decode(first["headers"]["payment-receipt"])["reference"].endswith(ch["id"][:16])
                assert "no-store" in first["headers"]["cache-control"]
            else:
                assert reply["result"]["data"]==dict(source="report",arg=mode,id=ch["id"])
                assert reply["result"]["_meta"][RECEIPT]["reference"].endswith(ch["id"][:16])
            a,b=process(client,fn("changed",t,owner=owner))
            assert a["deliveries"]==a["verifies"]==0 and (a["status"]==402 if fn is paid else b["error"]["code"]==-32043)
            a,b=process(client,fn(mode,encode(dict(decode(t),payload={"proof":"other"})),owner=owner))
            assert a["deliveries"]==a["verifies"]==0 and (a["status"]==402 if fn is paid else b["error"]["code"]==-32043)
            if fn is paid:
                a,b=process(client,dict(sent,clock=NOW+310000))
                assert a["status"]==201 and b==reply and a["verifies"]==a["deliveries"]==0
                assert a["headers"]["payment-receipt"]==first["headers"]["payment-receipt"]
        for failure in ["failed","refund-review","throws","rebuild"]:
            ch,t=challenge(client,fn(failure))
            req=fn(failure,t)
            r,b=process(client,dict(req,failure="failed" if failure=="rebuild" else failure))
            assert r["deliveries"]==r["verifies"]==1
            if fn is paid: assert r["status"]==502 and "payment-receipt" in r["headers"]
            else: assert b["result"]["isError"] and b["result"]["_meta"][RECEIPT]
            if failure=="rebuild":
                for part in ["claim","outcome"]:client("delete",key="mpp:"+part+":"+ch["id"])
            r,b=process(client,dict(req,clock=NOW+1000))
            assert r["verifies"]==0
            if failure in ("failed","rebuild"):
                assert r["deliveries"]==1 and "report" in r["body"]
            else:
                assert r["deliveries"]==0 and "refund review" in r["body"].lower()
                if fn is rpc:
                    assert b["error"]["data"]["receipt"] and "challenge" not in b["error"]["data"]
    large="q"*64000
    ch,t=challenge(client,rpc(large))
    assert len(ch["request"])<512
    assert process(client,rpc(large,t))[1]["result"]["data"]["arg"]==large
    for kwargs in [dict(verb="POST",body=compact(dict(data="a"))),dict(custom="one")]:
        ch,t=challenge(client,paid("custom",**kwargs))
        altered=dict(kwargs)
        if "body" in altered:altered["body"]="{}"
        else:altered["custom"]="two"
        assert process(client,paid("custom",t,**altered))[0]["status"]==402
        assert process(client,paid("custom",t,**kwargs))[0]["status"]==201
    return client.calls-count


def shared(clients):
    for i,client in enumerate(clients):
        other=clients[(i+1)%len(clients)]
        # Preserve encoded octets and order. All SDKs sign the same UTF-8 URL query.
        for suffix, expected in [("?q=O'Reilly&x=%2B", "?q=O%27Reilly&x=%2B"), ("?", "")]:
            path = "/api/report"+suffix
            _, token = challenge(client,dict(paid(),path=path),expected_query=expected)
            first,_ = process(other,dict(paid(token=token),path=path))
            assert first["status"]==201 and first["deliveries"]==1, (client.name,other.name,suffix,first)
        for fn in (paid,rpc):
            ch,t=challenge(client,fn("transfer",owner="alice"))
            first,a=process(other,fn("transfer",t,owner="alice"))
            assert first["verifies"]==first["deliveries"]==1,(other.name,first)
            again,b=process(client,fn("transfer",t,owner="alice"))
            assert a==b and again["verifies"]==again["deliveries"]==0
            ch,t=challenge(client,fn("race"))
            req=fn("race",t)
            responses=race(clients,dict(req,delay=100),count=3)
            assert sum(x["verifies"] for x in responses)==sum(x["deliveries"] for x in responses)==1
            assert all((r["status"] in (201,402) if fn is paid else r["status"]==200) for r in responses)
            assert process(other,req)[0]["deliveries"]==0
    if len(clients)>1:
        # Renew while delivery is slower than the initial claim. A second
        # process checks the live marker before replaying the recorded body.
        for i,client in enumerate(clients):
            other=clients[(i+1)%len(clients)]
            req=paid("slow",lease=0.4)
            req.pop("clock")
            # Keep the wall clock for issuance and claim renewals in this case.
            fresh=paid("slow")
            fresh.pop("clock")
            ch,t=challenge_live(client,fresh)
            req["headers"]={"authorization":"Payment "+t}
            with ThreadPoolExecutor(max_workers=1) as pool:
                flight=pool.submit(process,client,dict(req,delay=1200))
                deadline=time.monotonic()+5
                while not (first:=other("get",key="mpp:claim:"+ch["id"])):
                    if time.monotonic()>deadline:raise AssertionError((client.name,"claim missing"))
                    time.sleep(.02)
                time.sleep(.64)
                marker=other("get",key="mpp:claim:"+ch["id"])
                assert marker["at"]>first["at"],client.name
                r,b=process(other,req)
                assert r["status"]==402 and b["error"]=="in_progress" and r["deliveries"]==0
                assert flight.result()[0]["status"]==201
                assert process(other,req)[0]["deliveries"]==0


def challenge_live(c,req):
    _,b=process(c,req)
    raw=b["challenge"]
    return c("mpp",action="parse",value=raw),c("mpp",action="authorize",value=raw)


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("languages",nargs="*")
    parser.add_argument("--external",action="store_true")
    args=parser.parse_args()
    with sessions(args.languages or list(COMMANDS)) as clients:
        for c in clients:print("PASS",c.name,check(c),"MPP lifecycle and wire checks",flush=True)
        for backend in ["sqlite"]+(["postgres","redis"] if args.external else []):
            ns="mpp_"+secrets.token_hex(5)
            for c in clients:c("open",store=backend,namespace=ns)
            shared(clients)
            print("PASS",len(clients),backend,"workers, cross-SDK MPP retries and lease renewals",flush=True)

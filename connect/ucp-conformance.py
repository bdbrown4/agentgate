"""Exercise the independent UCP gateways with a local, credential-free merchant and no payment provider."""
import argparse
from copy import deepcopy
import json
from pathlib import Path

from consumer import COMMANDS, sessions

SITE="https://review.example"
PROFILE="https://assistant.example/.well-known/ucp"
SCHEMA=json.loads((Path(__file__).resolve().parents[1]/"sdks/go/gateway/ucp.schema.json").read_text(encoding="utf8"))
VERSION=SCHEMA["version"]
KEY="36da7511-0286-47b0-a3d1-5c08a7703ec0"
HANDLER=dict(id="shop",version="2026-09-01",schema="https://pay.example/instruments",spec="https://pay.example/docs")
HANDLERS={"example.pay.checkout":[dict(HANDLER,extra="not-published")]}
PLATFORM=dict(ucp={**SCHEMA["profile"],"payment_handlers":{"example.pay.checkout":[dict(HANDLER,id="platform")]}})
PINS={PROFILE:PLATFORM}
DEFAULT=dict(catalog=True,platforms=PINS)
INSTRUMENT=dict(id="ref",type="card",handler_id="shop")
PAYMENT=dict(payment=dict(instruments=[INSTRUMENT]))
ITEM=dict(item=dict(id="loaf"),quantity=2)
BASKET=dict(line_items=[ITEM])
totals=[dict(type="subtotal",amount=2200),dict(type="discount",amount=-200),dict(type="total",amount=2000)]
line=dict(id="line",item=dict(id="loaf",title="Two sourdough loaves",price=1100),quantity=2,totals=totals)
cart=dict(id="basket",currency="USD",line_items=[line],totals=totals,continue_url=SITE+"/review")
ready=dict(cart,id="checkout",status="ready_for_complete",links=[],**PAYMENT)
receipt=dict(id="receipt",permalink_url=SITE+"/order")
completed=dict(ready,status="completed",order=receipt)
order=dict(receipt,checkout_id="checkout",fulfillment={},currency="USD",totals=totals,
           line_items=[dict(line,status="partial",quantity=dict(total=2,fulfilled=1))])
OUTPUTS={**{v+"_cart":cart for v in ("create","get","update","cancel")},
         **{v+"_checkout":ready for v in ("create","get","update")},
         "complete_checkout":completed,"cancel_checkout":dict(ready,status="canceled"),"get_order":order}
SHOP=dict(cart="full",checkout=True,order=True,outputs=OUTPUTS,handlers=HANDLERS)
AXES=[("mini","Small","White",600,True),("bread","Large","White",1000,False),("rye","Small","Rye",900,True)]
PRODUCT=dict(id="loaf",title="Pan loaf",url=SITE+"/loaf",image=SITE+"/image",description="Sourdough 🍞",
             categories=["bread","sliced"],cost=200,variants=[
                 dict(id=i,title=size+" "+kind,currency="USD",amount=n,available=stock,secret="private",
                      options=[dict(name="size",label=size,cost=55),dict(name="kind",label=kind)])
                 for i,size,kind,n,stock in AXES])
OTHER=dict(id="roll",title="Roll",variants=[dict(id="unit",title="Each",currency="USD",amount=300,available=True)])
PRODUCTS=[PRODUCT,OTHER]
MISSING=object()


def wire(method,path,body=None,headers=None):
    return dict(method=method,path=path,body=body,headers=headers or {})


def rest(path="catalog/search",body=MISSING,method="POST",*,key=KEY,headers=None,drop=()):
    if body is MISSING:
        body={"query":" wheat "} if path=="catalog/search" else None
    h={"request-id":KEY, "ucp-agent":f'profile="{PROFILE}"', "signature":"test-signature"}
    if body is not None:
        h["content-type"]="application/json"
    if key:
        h["idempotency-key"]=key
    h.update(headers or {})
    for k in drop:
        h.pop(k,None)
    return wire(method,"/ucp/"+path,body if isinstance(body,str) else json.dumps(body,ensure_ascii=False)
                if body is not None else None,h)


def mcp(method,params,*,rid=1,headers=None,modern=False):
    h={"content-type":"application/json","accept":"application/json","signature":"test-signature",**(headers or {})}
    if modern:
        version="2026-07-28"
        h.update({"mcp-protocol-version":version,"mcp-method":method})
        if "name" in params: h["mcp-name"]=params["name"]
        params=dict(params,_meta={"io.modelcontextprotocol/protocolVersion":version,
                                  "io.modelcontextprotocol/clientCapabilities":{}})
    doc=dict(jsonrpc="2.0",method=method,params=params)
    if rid is not None: doc["id"]=rid
    return wire("POST","/ucp/mcp",json.dumps(doc,ensure_ascii=False),h)


def tool(name="search_catalog",args=None,*,platform=PROFILE,key=KEY,**kw):
    meta={"ucp-agent":{"profile":platform}}
    if key:
        meta["idempotency-key"]=key
    return mcp("tools/call",dict(name=name,arguments=dict(meta=meta,**(args if args is not None else
                dict(catalog=dict(query=" wheat "))))),**kw)


def cases():
    for x in [dict(site="http://review.example"),dict(site=SITE+"/base"),dict(site="https://Review.example:443"),
              dict(platforms={}),dict(platforms={SITE:PLATFORM}),dict(platforms={PROFILE+"?x":PLATFORM}),
              dict(platforms={PROFILE:{"ucp":{}}}),dict(catalog=False),dict(emptyCommerce=True),
              dict(handlers=HANDLERS),dict(cart="partial"),dict(order=True,omit="authorize"),
              dict(cart="handoff",omit="executeOnce"),dict(checkout=True,omit="approveCompletion"),
              dict(handlers={"bad":[HANDLER]},checkout=True),dict(handlers={"example.pay":[]},checkout=True),
              *[dict(checkout=True,handlers={"example.pay":[dict(HANDLER,**row)]}) for row in
              [dict(id="a b"),dict(schema="https://other.example/"),dict(spec="http://pay.example/x"),
               dict(spec="https://pay.example/x?secret"),dict(version="2026-02-29")]],
              dict(checkout=True,handlers={"example.pay":[HANDLER,HANDLER]})]:
        yield "startup",x,[],None
    profile=wire("GET","/.well-known/ucp")
    for config in [{},dict(catalog=False,cart="handoff"),dict(catalog=False,checkout=True),dict(order=True),SHOP]:
        yield "advertised",config,[profile,wire("HEAD","/.well-known/ucp"),wire("POST","/.well-known/ucp"),
            wire("GET","/ucp/mcp"),wire("GET","/mcp"),wire("GET","/ucp/catalog/search"),
            mcp("tools/list",{}),mcp("tools/list",{},modern=True),
            mcp("initialize",dict(protocolVersion="2025-11-25",clientInfo={"name":"test","version":"1"},capabilities={}))],None
    yield "protocol",dict(unpin=True),[rest(),tool(),tool(modern=True),tool(platform="https://other.example"),
        tool(headers={"ucp-agent":'profile="https://other.example"'}),tool(headers={"idempotency-key":"different"}),
        tool(headers={"ucp-agent":f'profile="{PROFILE}"',"idempotency-key":KEY}),tool(rid=None),tool(rid=True),
        tool(args={}),tool(args=dict(catalog={"query":"x","extra":"data"})),tool(key=None),
        wire("POST","/ucp/mcp","[]",{"content-type":"application/json"})],None
    yield "guard",dict(auth=True),[mcp("tools/list",{}),tool(),tool(headers={"authorization":"Bearer fixture"}),
        tool(headers={"x-api-key":"fixture"}),rest()],None
    for kw,status in [({"headers":{"origin":"https://elsewhere.example"}},403),
                      ({"headers":{"host":"elsewhere.example"}},403),
                      ({"headers":{"authorization":"Bearer one","x-api-key":"two"}},400),
                      ({"headers":{"request-id":"not-uuid"}},400),({"drop":["request-id"]},400),({"drop":["ucp-agent"]},400),
                      ({"headers":{"ucp-agent":"profile="+PROFILE}},400),
                      ({"headers":{"ucp-agent":'profile="https://other.example/"'}},403),
                      ({"headers":{"content-type":"text/plain"}},415),({"headers":{"content-encoding":"gzip"}},415),
                      ({"headers":{"content-type":'Application/JSON; Charset="UTF-8"'}},200),
                      ({"headers":{"content-type":"application/json; charset=utf-16"}},415)]:
        yield "headers",{},[rest(**kw)],status
    for profile_patch in [dict(version="2020-01-01"),dict(services={}),dict(capabilities={}),
                         dict(services={"dev.ucp.shopping":[dict(PLATFORM["ucp"]["services"]["dev.ucp.shopping"][0],
                                                  schema="https://another.example/data")]})]:
        yield "pins",dict(platforms={PROFILE:dict(ucp=dict(PLATFORM["ucp"],**profile_patch))}),[rest(),tool()],None
    for raw in ['{"query":"\\ud800"}','{"query":"x","signals":{"\\udfff":true}}',
                '{"query":"x","signals":{"count":'+('9'*309)+'}}','[]','{"query":"x","\\u0071uery":"x"}','null','{"query":"x","signals":{"a":0,"a":2}}',
                '{"query":"abc","context":{"q":1e900}}','{"query":'+("["*48+"0"+"]"*48)+"}",'{"query": x}',"\ufeff{}"]:
        yield "wire",{},[rest(body=raw)],400
    yield "limit",{},[rest(body="x"*262145)],413
    for path,body,status in [
        ("search",dict(query=" wheat ",signals={"secret":1},attribution={"ad":False},pagination={"limit":1}),200),
        ("search",dict(query="q",pagination=dict(cursor="p1",limit=2)),200),
        ("search",dict(filters={"price":{"min":700,"max":1000},"categories":["bread"]}),200),
        ("search",dict(filters={"price":{"min":200,"max":12}}),400),
        ("search",dict(filters={"price":{"max":99}},context={"currency":"CAD"}),400),
        ("search",dict(filters={"categories":["sliced"]}),200),
        ("search",{},400),("search",{"query":" "},400),("search",{"query":"x","sensitive_field":"x"},400),
        ("search",{"query":"x","pagination":{"cursor":"p0"}},400),
        ("lookup",dict(ids=["loaf","mini","rye","roll","unit","missing"]),200),
        ("lookup",dict(ids=["roll"]*51),400),("lookup",dict(ids=["rye","rye","unknown"]),200),
        ("lookup",dict(ids=["loaf","bread"],filters={"price":{"min":850}}),200),
        ("product",dict(id="loaf"),200),("product",dict(id="does-not-exist"),200),
        ("product",dict(id="mini",selected=[dict(name="kind",label="Rye")]),200),
        ("product",dict(id="loaf",selected=[]),200),("product",dict(id="loaf",selected=[dict(name="kind",label="Rye")]*2),400),
        *[("product",dict(id="loaf",selected=[dict(name="size",label="Large"),dict(name="kind",label="Rye")],
                     preferences=names),200) for names in [[],["size"],["kind"],["other","kind","size"]]]]:
        name={"search":"search_catalog","lookup":"lookup_catalog","product":"get_product"}[path]
        yield "catalog",{},[rest("catalog/"+path,body),tool(name,dict(catalog=body))],status
    foreign=dict(OTHER,variants=[dict(OTHER["variants"][0],currency="CAD")])
    for products in [[PRODUCT,foreign],[foreign,PRODUCT]]:
        for currency in ["USD","CAD"]:
            limits=dict(filters={"price":{"max":1200}},context={"currency":currency})
            yield "currency "+currency,dict(products=products),[
                rest(body=limits),tool("search_catalog",dict(catalog=limits)),
                rest("catalog/lookup",dict(limits,ids=["loaf","roll"]))],200
    for products in [[PRODUCT,PRODUCT],[dict(OTHER,id=" unit")],[dict(OTHER,url="http://invalid.example")],
                     [dict(OTHER,variants=[])],[dict(OTHER,variants=[dict(OTHER["variants"][0],amount=1.01)])],
                     [dict(OTHER,variants=[dict(OTHER["variants"][0],available=0)])],
                     [dict(PRODUCT,variants=[PRODUCT["variants"][0],dict(PRODUCT["variants"][1],currency="EUR")])],
                     [dict(PRODUCT,variants=[dict(PRODUCT["variants"][0],options=[dict(name="a",label="b")]*2)])]]:
        yield "invalid snapshot",dict(products=products),[rest()],500
    full=[dict(OTHER,id=f"x{i}",variants=[dict(OTHER["variants"][0],id=f"v{i}")]) for i in range(55)]
    yield "page",dict(products=full),[rest(body=dict(query="all",pagination={"limit":99}))],200
    bad=[dict(OTHER,variants=[dict(OTHER["variants"][0],id=f"k{i}") for i in range(250)],description="🍪"*8192)]
    yield "large projection",dict(products=bad),[rest("catalog/product",dict(id="roll",selected=[]))],500

    create=rest("carts",BASKET)
    purchase=rest("checkout-sessions/checkout/complete",PAYMENT)
    for op in SCHEMA["operations"][3:]:
        resource=op["capability"]
        name=op["name"]
        ident=dict(cart="basket",checkout="checkout",order="receipt")[resource]
        args={}
        if "{id}" in op["path"]:args["id"]=ident
        data=None
        if "body" in op:
            data=PAYMENT if name=="complete_checkout" else BASKET
            args[resource]=data
        req=rest(op["path"].strip("/").replace("{id}",ident),data,op["method"])
        yield name,SHOP,[req,tool(name,args),tool(name,args,modern=True)],201 if name.startswith("create_") else 200
    for mode in ("double","late","replay","raw","tamper","deny","merchantError","publicError"):
        yield mode,dict(SHOP,mode=mode,replay=cart),[create],{
            "raw":403,"tamper":403,"deny":403,"merchantError":500,"publicError":409}.get(mode,201)
    yield "handoff",dict(SHOP,cart="handoff"),[create],201
    yield "no URL",dict(cart="handoff",outputs={"create_cart":{k:v for k,v in cart.items() if k!="continue_url"}}),[create],500
    yield "handoff path",dict(cart="handoff"),[rest("carts/basket",method="GET")],404
    yield "conversion",SHOP,[rest("checkout-sessions",dict(cart_id="basket",line_items=[ITEM],buyer=dict(email="test"),context={})),
           tool("create_checkout",dict(checkout=dict(cart_id="basket")))],201
    yield "no cart",dict(checkout=True),[rest("checkout-sessions",dict(cart_id="basket"))],400
    yield "changed",SHOP,[create,rest("carts",dict(line_items=[]))],201
    for mode in ("noConsent","mutateTerms","mutateInput","double"):
        yield mode,dict(SHOP,mode=mode),[purchase],200 if mode=="double" else 403
    for changes in [dict(status="incomplete"),dict(expires_at="2000-01-01T00:00:00Z")]:
        yield "not ready",dict(SHOP,outputs=dict(OUTPUTS,get_checkout=dict(ready,**changes))),[purchase],409
    for req in [rest("carts",BASKET,key=None),rest("carts",dict(BASKET,currency="EUR")),
                rest("carts",dict(line_items=[dict(ITEM,quantity=0)])),rest("carts/basket/cancel",{}),
                rest("carts/basket%20",method="GET"),rest("carts/.hidden",method="GET"),
                rest("checkout-sessions/checkout/complete",dict(payment={})),
                rest("checkout-sessions/checkout/complete",dict(payment=dict(instruments=[dict(INSTRUMENT,handler_id="platform")]))),
                rest("checkout-sessions",dict(**BASKET,payment=dict(instruments=[{}])))]:
        yield "bad commerce",SHOP,[req],400
    for bad in [dict(payment_handlers={}),dict(payment_handlers={"example.pay.checkout":[dict(HANDLER,version="2021-01-01")]})]:
        yield "no handler",dict(SHOP,platforms={PROFILE:dict(ucp=dict(PLATFORM["ucp"],**bad))}),[purchase],400
    for patch in [dict(continue_url="https://untrusted.example/destination"),dict(context=dict(api_key="private")),
                  dict(buyer=dict(card={"number":"private"})),dict(totals=totals+totals),dict(line_items=[line,line]),
                  dict(links=[dict(type="x",url="http://bad.example")]),dict(extra=3),dict(id="invalid id"),
                  dict(context=dict(pictureUrl="javascript:void(0)")),dict(context={"nested":[{"AcCeSs_TOKEN":"private"}]})]:
        yield "private response",dict(SHOP,outputs=dict(OUTPUTS,create_cart=dict(cart,**patch))),[create],500
        yield "bad replay",dict(SHOP,mode="replay",replay=dict(cart,**patch)),[create],500
    for item in [dict(ready,id="wrong"),dict(ready,payment=dict(instruments=[dict(INSTRUMENT,handler_id="wrong")])),
                  dict(ready,status="completed"),dict(ready,actions={"next":1}),dict(ready,order=receipt),
                  dict(ready,payment=dict(instruments=[dict(INSTRUMENT,credential={"type":"payment"})]))]:
        yield "state",dict(SHOP,outputs=dict(OUTPUTS,get_checkout=item)),[purchase],500
    yield "order",dict(SHOP,outputs=dict(OUTPUTS,get_order=dict(order,line_items=[dict(order["line_items"][0],status="fulfilled")]))),[
        rest("orders/receipt",method="GET")],500
    yield "unauthorized completion",dict(SHOP,mode="deny"),[purchase,tool("complete_checkout",dict(id="checkout",checkout=PAYMENT))],403
    yield "auth before read",dict(SHOP,mode="deny"),[rest("orders/receipt",method="GET",key=None)],403
    for bad_body in (dict(line_items=[dict(ITEM,id="mine")]),dict(**BASKET,payment={}),dict(status="ready",**BASKET),
                     dict(line_items=[dict(ITEM,item=dict(id="x",quantity_unit={"unit":"kg"}))]),
                     dict(line_items=[dict(ITEM,item=dict(id="x",price=1))]),dict(line_items=[dict(ITEM,quantity=True)])):
        yield "client terms",SHOP,[rest("carts",bad_body),tool("create_cart",dict(cart=bad_body))],400
    for attr in ("authorization","payment_credential","accessToken","refresh.token","primary-account-number",
                 "networkToken","token","secret_Key","cvc2","cryptogram","IBAN","cvv","routing_number","card.pin"):
        if attr=="card.pin":
            material=dict(card=dict(number="redacted"))
        else:
            material={attr:"redacted"}
        yield "replay redaction",dict(SHOP,mode="replay",replay=dict(cart,context=dict(trace=[material]))),[create],500
    yield "checkout input",SHOP,[rest("checkout-sessions/checkout/complete",dict(PAYMENT,cart_id="ignored")),
        tool("complete_checkout",dict(id="checkout",checkout=PAYMENT))],200
    yield "order quantities",dict(SHOP,outputs=dict(OUTPUTS,get_order=dict(order,
       line_items=[dict(order["line_items"][0],status="removed",quantity=dict(total=0,fulfilled=0))]))),[
          rest("orders/receipt",method="GET",key=None)],200
    complete=tool("complete_checkout",dict(id="checkout",checkout=PAYMENT))
    for change in [dict(status="complete_in_progress"),dict(status="requires_escalation")]:
        yield "pending",dict(SHOP,outputs=dict(OUTPUTS,complete_checkout=dict(ready,**change))),[purchase,complete],200
    for change in [dict(status="complete_in_progress",order=receipt),dict(status="canceled"),dict(status="ready_for_complete")]:
        yield "wrong transition",dict(SHOP,outputs=dict(OUTPUTS,complete_checkout=dict(ready,**change))),[purchase,complete],500
    yield "profile root",dict(site=SITE+"/"),[profile],200
    mix=[dict(OTHER,id="p"+str(i),description="🍞"*8192,variants=[dict(OTHER["variants"][0],id="v"+str(i)+"-"+str(j),
        options=[dict(name="size",label="one")]) for j in range(6)]) for i in range(4)]
    yield "large private data",dict(products=[dict(OTHER,owner_notes="ignored"*8000)]),[rest()],200
    yield "budgeted",dict(products=mix),[rest(body=dict(query="bag",pagination=dict(limit=2)))],200
    mixed=[dict(OTHER,variants=[dict(OTHER["variants"][0],id=f"k{i}",options=[dict(name=f"field{i}",label="a")]) for i in range(17)])]
    yield "axes",dict(products=mixed),[rest()],500
    yield "invalid MCP signature",SHOP,[tool("create_cart",dict(cart=BASKET),headers={"ucp-agent":'profile="https://other.example/"'}),
         tool("create_cart",dict(cart=BASKET),headers={"idempotency-key":"123"}),tool("create_cart",dict(cart=BASKET),rid=None),
         tool("create_cart",dict(cart=BASKET),key=None)],200


def normalize(res):
    if res.get("invalid") or "ucp" in res:return res
    for r in res["replies"]:
        h=r["headers"]
        r["headers"]={k:v for k,v in h.items() if k in ("allow","cache-control","mcp-session-id","access-control-allow-origin","www-authenticate")}
        if "access-control-allow-origin" in h:
            assert h["access-control-allow-origin"]=="*" and h["x-content-type-options"]=="nosniff"
        if r["status"]==200 and r["body"]:assert h["content-type"].split(";")[0]=="application/json"
        assert "mcp-session-id" not in r["headers"]
        s=r["body"]
        if not s:continue
        try: b=r["body"]=json.loads(s)
        except ValueError: continue
        if not isinstance(b,dict):continue
        result=b.get("result",{})
        if "structuredContent" in result:
            assert json.loads(result["content"][0]["text"])==result["structuredContent"]
            del result["content"]
        if "serverInfo" in result:
            result["serverInfo"].pop("version",None)
        result.get("_meta",{}).get("io.modelcontextprotocol/serverInfo",{}).pop("version",None)
        if "tools" in result:
            result["tools"].sort(key=lambda t:t["name"])
        if "error" in b and isinstance(b["error"],dict):
            assert "sensitive_field" not in str(b["error"])
        if r["status"]>=400:assert "private details" not in str(b)
    return res


def compare(x,y,prefix=""):
    if type(x)!=type(y):return prefix,type(x),type(y)
    if isinstance(x,dict):
        if x.keys()!=y.keys():return prefix,x.keys()-y.keys(),y.keys()-x.keys()
        for k in x:
            if x[k]!=y[k]:return compare(x[k],y[k],prefix+"."+k)
    if isinstance(x,list):
        if len(x)!=len(y):return prefix,len(x),len(y)
        for i,z in enumerate(x):
            if z!=y[i]:return compare(z,y[i],prefix+f"[{i}]")
    return prefix,str(x)[:180],str(y)[:180]


def variants():
    parser=argparse.ArgumentParser()
    parser.add_argument("languages",nargs="*")
    args=parser.parse_args()
    langs=list(dict.fromkeys(["typescript",*(args.languages or COMMANDS)]))
    with sessions(langs) as peers:
        try:
            for p in peers:
                p("open",store="memory",namespace="shop")
            for i,(name,cfg,requests,status) in enumerate([("platform",{"action":"platform"},[],None),*cases()]):
                for index,p in enumerate(peers):
                    result=p("ucp",**{**DEFAULT,"products":PRODUCTS,**cfg,"requests":requests})
                    if name!="platform":
                        result=normalize(result)
                    if index:
                        if result!=expected:
                            raise AssertionError((p.name,i,name,compare(result,expected)))
                    else:
                        expected=result
                        if name=="startup":assert expected=={"invalid":True},(i,cfg,result)
                        if name=="platform":continue
                        if name!="startup":
                            assert len(result["replies"])==len(requests)
                            if status:assert result["replies"][0]["status"]==status,(i,name,result)
                            if name=="double":assert sum(a["step"] in ("create_cart","complete_checkout") for a in result["events"])==1
                            if name=="conversion":assert result["events"][0]["body"]=={"cart_id":"basket"}
                            if name=="invalid MCP signature":assert result["events"]==[]
                            if name=="checkout input":assert result["events"][0]["body"]==PAYMENT
                            if name=="replay redaction":assert "redacted" not in json.dumps(result["replies"])
                            if name=="catalog":assert '"cost"' not in json.dumps(result) and '"secret"' not in json.dumps(result)
                            if name.startswith("currency "):
                                target="roll" if name.endswith("CAD") else "loaf"
                                for r in result["replies"]:
                                    wire=r["body"]
                                    snapshot=wire.get("result",{}).get("structuredContent",wire)
                                    assert [v["id"] for v in snapshot["products"]]==[target],(name,snapshot)
            for p in peers:print("PASS",p.name,i+1,"UCP merchant and catalog scenarios",flush=True)
        except BaseException:
            import traceback
            traceback.print_exc()
            raise


if __name__=="__main__":
    variants()

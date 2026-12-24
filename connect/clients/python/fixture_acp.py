import json
from agentgate_connect import payments as p, AgentGateway, Principal, ApprovalGate
from fixture_approval import exchange,SITE


async def run(store,c):
    sandbox=p.SandboxMethod(c.get("behaviors",[]))
    gate=ApprovalGate(store,url=lambda i:SITE+"/consent/"+i) if c.get("approvals") else None
    engine=p.PaymentsEngine(store,[sandbox],approvals=gate)
    def auth(key,_):
        who="bob" if key=="bob" else "alice"
        scopes={"denied":(),"viewer":("payments:read",)}.get(key,("payments:pay",))
        return Principal(who,who,scopes) if key in ("alice","bob","denied","viewer") else None
    g=AgentGateway(name="Merchant",url=SITE,base_path="/api",state=store,verify=auth,required=True)
    usd=p.money_format("USD",2)
    merchant=p.SandboxAcpMerchant({"tea":dict(name="Tea",price=p.money(125,usd)),"bread":dict(name="Bread",price=p.money(460,usd))},
      name="Local shop",token_secret="test-only",shipping=p.money(100,usd),sign_checkout=lambda t:f'test-{t["id"]}-{t["revision"]}')
    p.mount_acp(g,store=store,engine=engine,merchant=merchant,method=lambda _:"sandbox",now=lambda:c["clock"])
    token=merchant.issue_token(c.get("tokenOwner","alice"),c.get("tokenSession"))
    if c.get("body"): c["body"]=c["body"].replace("TEST_TOKEN",token)
    v=await exchange(g,c)
    if c.get("repeat"): v["repeated"]=await exchange(g,c)
    assert token not in json.dumps(v)
    return dict(v,dispatches=len(sandbox.dispatches),captures=sandbox.captures)

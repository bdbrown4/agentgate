import json
from agentgate_connect import payments as p, AgentGateway, Principal, ApprovalGate
from agentgate_connect.policy import ToolPolicy,PolicyRule
from fixture_approval import exchange, SITE


def user(name):
    scopes={"viewer":("payments:read",),"buyer":("payments:pay",)}.get(name,("payments:read","payments:pay"))
    return Principal(name,name,scopes)


async def run(store,c):
    sandbox=p.SandboxMethod(c.get("behaviors",[]))
    rule=c.get("rule")
    policy=ToolPolicy([PolicyRule(rule["effect"],rule["tool"],max_uses=rule.get("maxUses"))]) if rule else None
    gate=ApprovalGate(store,url=lambda i:SITE+"/consent/"+i) if c.get("approvals") else None
    budget=p.SpendBudget(store,c["limits"])
    engine=p.PaymentsEngine(store,[sandbox],budget=budget,policy=policy,approvals=gate)
    g=AgentGateway(name="Merchant",url=SITE,base_path="/api",state=store,
                   verify=lambda k,_:user(k) if k in ("viewer","buyer","alice","bob") else None)
    p.mount_payments(g,engine=engine,merchant="Café 🥐",price=p.catalog_price({"茶":p.money(125,p.money_format("USD",2))},"v7"))
    ident=approval=None
    results=[]
    for s in c["steps"]:
        match s["action"]:
            case "pay":
                v=s["input"]
                result=await engine.pay(user(s["caller"]),action=v["action"],merchant=v["merchant"],items=v["items"],total=v["total"],
                    idempotency_key=v["idempotencyKey"],tool=v["tool"],method=v.get("method"))
                ident=result.get("operationId") or result.get("receipt",{}).get("operationId") or ident
                approval=result.get("approvalId") or approval
            case "decide":
                result=(await gate.decide(approval,s["decision"],user("reviewer")))["status"]
            case "reconcile":
                result=await engine.reconcile(s.get("id",ident))
            case "http":
                got=await exchange(g,s)
                result=dict(status=got["status"],body=json.loads(got["body"]))
        results.append(result)
    return dict(steps=results,dispatches=sandbox.dispatches,captures=sandbox.captures,total=await budget.window_total("USD"))

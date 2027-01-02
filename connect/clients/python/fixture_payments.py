import json
from agentgate_connect import payments as p, AgentGateway, Principal, ApprovalGate
from agentgate_connect.policy import ToolPolicy,PolicyRule
from fixture_approval import exchange, SITE


class ReceiptSnapshot:
    def __init__(self, receipt):
        self.receipt = receipt

    async def get(self, operation_id):
        return self.receipt if self.receipt["operationId"] == operation_id else None

    async def save(self, receipt):
        pass


class FaultStore:
    def __init__(self, store, options):
        self.store = store
        self.fault = options.get("fault")
        self.persist = options.get("persistFault")
        self.after = options.get("afterWrite")

    def __getattr__(self, member):
        return getattr(self.store, member)

    async def add(self, key, value, ttl=None):
        added = await self.store.add(key, value, ttl)
        if added and self.fault == "budget-index" and key.startswith("payments:budget:live:"):
            self.fault = None
            raise OSError("injected record failure")
        return added

    async def set(self, key, value, ttl=None):
        point = None
        if key.startswith("payments:engine:outcome:"):
            point = "outcome"
        if key.startswith("payments:engine:terms:"):
            point = "reference" if value.get("providerReference") else "terms"
        if point and self.fault == point:
            if not self.persist:
                self.fault = None
            if self.after:
                await self.store.set(key, value, ttl)
            raise OSError("injected record failure")
        await self.store.set(key, value, ttl)


def user(name):
    scopes={"viewer":("payments:read",),"buyer":("payments:pay",)}.get(name,("payments:read","payments:pay"))
    return Principal(name,name,scopes)


async def run(store,c):
    sandbox=p.SandboxMethod(c.get("behaviors",[]))
    if "evidence" in c:
        async def status(request):
            return c["evidence"]
        sandbox.status = status
    rule=c.get("rule")
    policy=ToolPolicy([PolicyRule(rule["effect"],rule["tool"],max_uses=rule.get("maxUses"))]) if rule else None
    gate=ApprovalGate(store,url=lambda i:SITE+"/consent/"+i) if c.get("approvals") else None
    state = FaultStore(store,c) if c.get("fault") else store
    budget=p.SpendBudget(state,c["limits"])
    archive = ReceiptSnapshot(c["archive"]) if "archive" in c else None
    engine=p.PaymentsEngine(state,[sandbox],budget=budget,policy=policy,approvals=gate,receipts=archive)
    g=AgentGateway(name="Merchant",url=SITE,base_path="/api",state=store,
                   verify=lambda k,_:user(k) if k in ("viewer","buyer","alice","bob") else None)
    p.mount_payments(g,engine=engine,merchant="Café 🥐",price=p.catalog_price({"茶":p.money(125,p.money_format("USD",2))},"v7"))
    ident=approval=None
    results=[]
    for s in c["steps"]:
        match s["action"]:
            case "pay":
                v=s["input"]
                try:
                    result=await engine.pay(user(s["caller"]),action=v["action"],merchant=v["merchant"],items=v["items"],total=v["total"],
                        idempotency_key=v["idempotencyKey"],tool=v["tool"],method=v.get("method"))
                except OSError as exc:
                    if str(exc) != "injected record failure":
                        raise
                    results.append("storage-error")
                    continue
                ident=result.get("operationId") or result.get("receipt",{}).get("operationId") or ident
                approval=result.get("approvalId") or approval
            case "decide":
                result=(await gate.decide(approval,s["decision"],user("reviewer")))["status"]
            case "reconcile":
                if isinstance(state, FaultStore):
                    state.fault = None
                result=await engine.reconcile(s.get("id",ident))
            case "http":
                got=await exchange(g,s)
                result=dict(status=got["status"],body=json.loads(got["body"]))
        results.append(result)
    return dict(steps=results,dispatches=sandbox.dispatches,captures=sandbox.captures,total=await budget.window_total("USD"))

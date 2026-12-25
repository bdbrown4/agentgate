import asyncio
import hashlib
from agentgate_connect import (
    ApprovalGate,StateTaskStore,Principal,FederationInventory,compare_federation_inventories,
    create_federated_gateway,plan_federation,
)
from fixture_approval import SITE,exchange


async def run(store,c):
    events=[]
    count=dict(checks=0,credentials=0)

    def enabled():
        count["checks"]+=1
        if c["switch"]=="error":
            raise RuntimeError()
        return c["switch"]!="stop" or count["checks"]<=c["stopAt"]

    def headers():
        count["credentials"]+=1
        return {"authorization":"Bearer operator","x-service":"gateway","cookie":"host-only","host":"no-site.invalid",
                 "mcp-session-id":"bogus","proxy-authorization":"private","mcp-name":"bogus","a2a-version":"bogus"}

    async def observe(event):
        events.append(event)

    def local(msg,ctx):
        return dict(kind="message",role="agent",messageId="here",parts=[dict(kind="text",text="local")])
    inventory=None
    try:
        if c.get("action")=="diff":
            return compare_federation_inventories(c["approved"],c["candidate"])
        agents={"store":StateTaskStore(store),"scopes":c.get("scopes",[])}
        if c.get("fallback"):
            agents["on_message"]=local
        options=dict(name="Federation",url=SITE,state=store,surfaces=c.get("surfaces"),required=c.get("required",False),
            keys=[] if c.get("noIdentity") else [dict(key="alice",scopes=["read","talk"]),dict(key="bob",scopes=["talk"])],
            a2a=agents,approvals=ApprovalGate(store,require=c["approval"]) if "approval" in c else None)
        if isinstance(c.get("tenant"), str):
            identity = "key:" + hashlib.sha256(b"alice").hexdigest()[:8]
            def verify(key, _request):
                if key == "alice":
                    return Principal(identity, "Alice", ("read", "talk"), tenant=c["tenant"])
            options.update(keys=[], verify=verify)
        controls=dict(allowedOrigins=c.get("origins"),onEvent=observe)
        if "switch" in c or "enabled" in c:
            controls["enabled"]=enabled if c.get("switch") else c["enabled"]
        config={key:[dict(s,headers=headers) if c.get("service") else s for s in c.get(key,[])] for key in ("mcp","a2a")}
        config["controls"]=controls
        if c["action"]=="plan":
            report=plan_federation(options,config,c["review"])
            if options["approvals"]:
                # Reusing a planned configuration must not attempt a second mount.
                await create_federated_gateway(options,dict(config,controls=dict(controls,enabled=False)))
            return report
        inventory=FederationInventory(**c["review"])
        gateway=await create_federated_gateway(options,dict(config,inventory=inventory))
        replies=[await exchange(gateway,req) for req in c.get("requests",[])]
        await asyncio.sleep(c.get("settleMs",0)/1000)
        return dict(events=events,**count,replies=replies,summary=inventory.summary(),plan=inventory.plan(),snapshot=inventory.snapshot())
    except Exception:
        await asyncio.sleep(0.01)
        if inventory:
            try:
                return dict(invalid=True,events=events,**count,summary=inventory.summary(),snapshot=inventory.snapshot())
            except ValueError:
                pass
        return dict(invalid=True,**count)

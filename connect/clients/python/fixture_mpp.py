import asyncio
from starlette.responses import JSONResponse
from agentgate_connect import payments as p,AgentGateway
from fixture_approval import SITE,exchange


async def run(store,c):
    counts=dict(deliveries=0,verifies=0)
    class Sandbox(p.SandboxMppMethod):
        def verify(self,challenge,payload):
            counts["verifies"]+=1
            return super().verify(challenge,payload)
    sandbox=Sandbox("local-sandbox-only")
    m=p.Mpp(store,methods=[sandbox],default_method="sandbox",realm="review.example",
            challenge_key="fixture-mpp-key",lease_seconds=c.get("lease",30),
            **(dict(now=lambda:c["clock"]) if "clock" in c else {}))
    try:
        v=c.get("value")
        match c["action"]:
            case "constants":return [p.MPP_DRAFT,p.MPP_MCP_BINDING,sandbox.capabilities()]
            case "parse":return p.parse_challenge(v)
            case "decode":return p.decode_credential(v)
            case "serialize":return p.serialize_challenge(v)
            case "issue":return m.issue(v,**c.get("options",{}))
            case "authorize":return p.encode_credential(dict(challenge=v,payload=sandbox.issue(p.parse_challenge(v)["id"])))
            case "verify":return await m.verify(v,c["request"],method=c.get("paymentMethod"))
            case "renew":return await m.renew(v)
            case "record":return await m.record(v,c["delivered"])
            case "fail":return await m.fail(v,state=c.get("state","failed"))
            case "outcome":return await m.outcome(v)
            case "http":pass
            case _:raise ValueError()
        g=AgentGateway(name="Pay",url=SITE,base_path="/api",state=store,
                       keys=[dict(key="alice"),dict(key="bob")] if c.get("auth") else [])
        async def deliver(ctx):
            counts["deliveries"]+=1
            if c.get("delay"): await asyncio.sleep(c["delay"]/1000)
            if c.get("failure"): raise ValueError("private provider error")
            return dict(source="report",id=ctx["fulfillmentId"])
        async def http(req,ctx):return JSONResponse(await deliver(ctx),201,headers={"x-report":"ready"})
        async def rpc(args,ctx):return dict(data=dict(await deliver(ctx),arg=args.get("q")))
        def failure(*_):
            if c.get("failure")=="throws":raise ValueError("secret")
            return c.get("failure","failed")
        p.mount_mpp(g,mpp=m,path="/report",method=c.get("verb","GET"),auth=bool(c.get("auth")),
                    price=p.money(175,p.money_format("USD",2)),description='Daily "index"',
                    request=(lambda req:dict(edition=c["custom"])) if c.get("custom") else None,
                    deliver=http,on_delivery_failure=failure,mcp_tool=p.MppTool("paid_report",dict(type="object"),rpc))
        return dict(await exchange(g,c),**counts)
    except p.MppError as e:return dict(refused=True,code=e.code)

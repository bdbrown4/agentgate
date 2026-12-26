import httpx
from agentgate_connect import AgentGateway, Principal, ApprovalGate, McpAnalytics

SITE = "https://review.example"


def reviewer(name):
    return (Principal(name, name, ("approvals:admin",) if name == "admin" else (),
                      tenant="other" if name == "outside" else "bakery") if name else None)


async def exchange(g, c):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=g, client=(c.get("remote", "127.0.0.1"), 1)),
                                 base_url=SITE) as client:
        r = await client.request(c["method"], c["path"], headers=c["headers"], content=c.get("body"))
        return dict(status=r.status_code, headers=dict(r.headers), body=r.text)


async def run(store, c):
    if c["action"] == "http":
        gate = ApprovalGate(store, path="/review", csrf_secret="fixture-only", separate_requester=True,
                            require=["reserve"], describe=lambda *_: "Hold <one> loaf.",
                            authenticate_approver=None if c.get("noSession") else
                            lambda req, _: reviewer(req.headers.get("x-reviewer")),
                            channels=[("offline", lambda d: None), ("host", lambda d: {
                                "isError": True, "content": [{"type": "text", "text": "Sent"}]
                            } if d["arguments"].get("channel") else None)])
        events = []

        def collect(row):
            events.append(dict(row))
            raise ValueError("sink offline")

        def classify(request):
            hint = request.headers.get("x-hint")
            if hint == "throw":
                raise ValueError("classifier offline")
            return hint

        metrics = McpAnalytics(classify=classify, on_count=collect) if "analytics" in c else None
        g = AgentGateway(name="Approval test", url=SITE, base_path="/api", approvals=gate, state=store,
                         mcp_analytics=metrics,
                         verify=lambda key, _: reviewer(key) if key in ("alice", "bob") else None)

        def parse(args):
            return {"units": int(args["quantity"])} if "quantity" in args else args

        @g.tool("reserve", description="Request a hold", public=True, input_schema={"type": "object"}, parse_input=parse)
        async def reserve(args, ctx):
            return {"content": [{"type": "text", "text": "Executed"}],
                    "structuredContent": {"executed": await store.incr("effects"), "units": args.get("units")}}
        if metrics:
            @g.tool("quote", description="Local quote", public=True, input_schema={"type": "object"})
            async def quote(args, ctx):
                return dict(content=[dict(type="text", text="private")], isError=args.get("fail") is True,
                            structuredContent={"approval": {"status": "pending"}})
            responses = [await exchange(g, req) for req in c["analytics"]]
            return dict(events=events, snapshot=metrics.snapshot(), responses=responses)
        return await exchange(g, c)
    gate = ApprovalGate(store, url=lambda ident: SITE + "/api/review/" + ident, pending_limit=c.get("limit", 100),
                        ttl_ms=c.get("ttlMs", 300_000))
    match c["action"]:
        case "check":
            return await gate.check(reviewer(c["caller"]), c["tool"], c["args"], revision=c.get("revision"),
                                    independent=c.get("independent", False))
        case "get": return await gate.get(c["id"])
        case "decide": return await gate.decide(c["id"], c["decision"], reviewer(c.get("reviewer")))
        case "revoke": return await gate.revoke(c["id"])
        case _: raise ValueError("Invalid approval action")

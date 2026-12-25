import json
from agentgate_connect import AgentGateway, ApprovalGate, import_openapi_tools
from fixture_approval import SITE, exchange


async def run(store, c):
    try:
        async def secret():
            return "Bearer service-test"
        tools = import_openapi_tools(json.dumps(c["doc"]) if c.get("raw") else c["doc"],
            parse_document=json.loads, base_url=c["endpoint"], filter=lambda op:op.operation_id!="omit",
            name=(lambda op:"new!"+(op.operation_id or "daily")) if c.get("rename") else None,
            headers=lambda op: {"X-Host-Code":"host"}, upstream_auth=secret,
            include_sensitive_headers=c.get("sensitive"),public=lambda _:not c.get("implicit"),
            scopes=lambda op:["api"] if op.operation_id in ("private","create") else [],
            require_approval=lambda op:op.method=="delete")
        g=AgentGateway(name="Import",url=SITE,approvals=ApprovalGate(store),keys=[dict(key="agent-key",scopes=["api"])])
        for tool in tools:
            tool.register(g)
    except ValueError:
        return {"invalid":True}
    return await exchange(g,c)

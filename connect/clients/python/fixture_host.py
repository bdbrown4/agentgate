from starlette.requests import Request
from starlette.responses import Response

from agentgate_connect import AgentGateway, mcp_server_card_url
from fixture_approval import SITE, exchange


async def run(c):
    if c.get("constants"):
        import agentgate_connect as sdk
        from agentgate_connect.payments import AP2_VERSIONS
        return dict(paths=dict(sdk.DOCUMENT_PATHS), schema=sdk.SERVER_CARD_SCHEMA_URL,
                    mandates=dict(AP2_VERSIONS),
                    media=[sdk.MCP_SERVER_CARD_TYPE, sdk.A2A_AGENT_CARD_TYPE, sdk.AI_CATALOG_TYPE])
    g = AgentGateway(name="Host", url=SITE, base_path="/api", required=c["required"], keys=c["keys"],
                     server_card_url=c.get("card"), server_info={"name": "Host", "version": "1.0.0"})

    @g.tool("reserve", scopes=["read", "edit"], input_schema={"type": "object"})
    @g.tool("price", public=True, input_schema={"type": "object"})
    @g.resource("shop://menu", name="Menu", scopes=["read"])
    @g.prompt("browse", scopes=["read"])
    async def unused(*_):
        raise AssertionError("Discovery should never invoke the handler")

    if c.get("path"):
        return await exchange(g, c)
    headers = [(k.lower().encode(), v.encode()) for k, v in c["headers"].items()]
    p = await g.require_auth(Request(dict(type="http", path="/host", method="GET", headers=headers)))
    if isinstance(p, Response):
        return dict(status=p.status_code, challenge=p.headers["www-authenticate"])
    d = g.decide_tool_call(p, "reserve")
    return dict(id="guest" if p.anonymous else p.id, name=p.name, scopes=p.scopes, anonymous=p.anonymous,
                allow=d.allowed, reason=d.reason, requiredScopes=d.required_scopes,
                visible=[t["name"] for t in g.visible("tools", p)], price=g.decide_tool_call(p, "price").allowed,
                resource=g.can_read(p, "resources", "shop://menu"), prompt=g.can_read(p, "prompts", "browse"),
                unknown=g.decide_tool_call(p, "missing") is not None or g.can_read(p, "prompts", "missing"),
                card=mcp_server_card_url(g))

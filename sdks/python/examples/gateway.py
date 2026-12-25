"""A standalone bakery using the public Python gateway. Requires no Node process."""
import os
import uuid

from starlette.responses import HTMLResponse, Response
from agentgate_connect import AgentGateway, agent_discovery_headers, agent_head_tags, agent_notice, markdown_page, prefers_markdown, web_mcp_loader

port = int(os.getenv("PORT", "8000"))
url = f"http://127.0.0.1:{port}"
name = "Example Bakery"
hints = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}


async def pickup(message, ctx):
    return {"kind": "message", "role": "agent", "messageId": str(uuid.uuid4()),
            "parts": [{"kind": "text", "text": "Pickup only."}, {"kind": "data", "data": {"pickup": True}}]}


gateway = AgentGateway(
    name=name, url=url, description="Pickup quotes for a local bakery.",
    server_info={"name": "bakery", "version": "1.0.0"},
    instructions="Use quote_cart for an estimate. No inventory is held and no payment is taken.",
    keys=[{"name": "reader", "key": os.environ["AGENTGATE_PREVIEW_TOKEN"], "scopes": ["inventory:read"]}],
    origins=["https://reader.example"],
    guides={"agents": True, "agentsMarkdown": True, "llmsTxt": True, "tokens": True,
            "facts": [{"title": "Policy", "body": "Pickup only."}]},
    web_mcp={"credentials": "omit", "result": "structured"},
    a2a={"public": True, "provider": {"organization": name, "url": url}, "documentation_url": url + "/agents",
         "skills": [{"id": "plan", "name": "Plan pickup", "description": "Check pickup details."}],
         "on_message": pickup},
)


@gateway.tool("quote_cart", title="Quote a basket", public=True, annotations=hints,
              description="Price a basket of sourdough loaves.",
              input_schema={"type": "object", "additionalProperties": False, "required": ["quantity"],
                            "properties": {"quantity": {"type": "integer", "minimum": 1, "maximum": 12},
                                           "sliced": {"type": "boolean", "default": False}}},
              output_schema={"type": "object", "additionalProperties": False,
                             "required": ["totalCents", "currency", "sliced"],
                             "properties": {"totalCents": {"type": "integer"}, "currency": {"type": "string"},
                                            "sliced": {"type": "boolean"},
                                            "detail": {"type": "string", "x-agentgate-compact": "omit"}}})
async def quote(args, ctx):
    ctx.progress(1, 1, "Priced")
    qty = args["quantity"]
    return {"content": [{"type": "text", "text": f"Estimated total ${qty * 10}.00."}],
            "structuredContent": {"totalCents": qty * 1000, "currency": "USD",
                                  "sliced": args.get("sliced", False), "detail": "Pickup only."}}


@gateway.tool("stock", scopes=["inventory:read"], description="Read internal stock.", annotations=hints,
              input_schema={"type": "object", "additionalProperties": False})
async def stock(args, ctx):
    return {"content": [{"type": "text", "text": "8 loaves"}], "structuredContent": {"remaining": 8}}


@gateway.resource("bakery://policy", name="Pickup policy", mime_type="text/plain")
async def policy():
    return {"contents": [{"uri": "bakery://policy", "mimeType": "text/plain", "text": "Pickup only."}]}


@gateway.resource("bakery://orders", name="Order instructions", mime_type="text/plain", scopes=["inventory:read"])
async def orders():
    return {"contents": [{"uri": "bakery://orders", "text": "Staff only."}]}


prompt = {"description": "Plan pickup.", "arguments": [{"name": "day", "required": True}]}


@gateway.prompt("staff", scopes=["inventory:read"], **prompt)
@gateway.prompt("plan", **prompt)
async def plan(args):
    return {"messages": [{"role": "user", "content": {"type": "text", "text": "Pickup on " + args["day"]}}]}


@gateway.route("GET", "/webmcp.mjs")
async def browser_loader(req):
    return Response(web_mcp_loader(), media_type="text/javascript")


@gateway.route("HEAD", "/")
@gateway.route("HEAD", "/index.md")
@gateway.route("GET", "/")
@gateway.route("GET", "/index.md")
async def homepage(req):
    links = {"absolute": True, "markdown_url": "/index.md"}
    headers = agent_discovery_headers(gateway, **links)
    headers["vary"] = "Accept"
    if req.url.path == "/index.md" or prefers_markdown(req.headers.get("accept")):
        return markdown_page(f"# Example Bakery\n\nConnect via MCP at {url}/mcp\n\nPickup only.\n",
                             tokens=True, headers=headers)
    return HTMLResponse("<!doctype html><html><head>" + agent_head_tags(gateway, **links)
                        + f'</head><body><h1>Example Bakery</h1><p>Connect via MCP at <a href="/mcp">{url}/mcp</a></p>'
                        + agent_notice(gateway, absolute=True)
                        + '<a href="/.well-known/mcp-server-card.json">MCP tool card</a> '
                        + '<a href="/.well-known/agent-card.json">A2A card</a>' + "</body></html>",
                        headers=headers)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(gateway, host="127.0.0.1", port=port, log_level="warning", proxy_headers=False)

# Python and ASGI

Run AgentGate as an ASGI application on Uvicorn. Use the same Python package to inspect any gateway over HTTP or a trusted local MCP executable over stdio. The server and Doctor run without Node.js.

The example prices two sliced loaves at $10 each. It binds only to `127.0.0.1`, stores no orders and contacts no external service. Run one example at a time. The only active business tool is `quote_cart`. Its price is fixed in the handler, so a caller cannot supply a different price.

Use `agentgate_connect.testing.run_read_only_contract` to [check one read-only operation](contract-testing.md) over MCP, WebMCP and A2A. In an isolated fixture, supply an independent state observer and a browser driver. The test checks the same expected result on each route and stops if monitored state changes.

Use `agentgate_connect.transactions.TransactionJournal` to [share one approved purchase across routes](transactions.md). In a disposable fixture, `agentgate_connect.testing.run_transaction_contract` checks the receipt and independently observed effects after concurrent attempts, a lost reply or cancellation. A durable store and a provider lookup are required for recovery across workers.

## Install the SDK

Use Python 3.11 or newer in a fresh virtual environment. Install the [Python distribution](https://pypi.org/project/agentgate-connect/) inside that environment.

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install agentgate-connect==1.4.1
```

For PowerShell, activate the environment with `.venv\Scripts\Activate.ps1`. The distribution is `agentgate-connect`. Import it as `agentgate_connect`. The base install includes Uvicorn, Starlette, HTTPX, PyJWT and the Python MCP library. Install `"agentgate-connect[storage]==1.4.1"` if you need the optional Redis or PostgreSQL drivers.

## Register the tool

Save the following file as `bakery.py`. The quantity is a required integer between 1 and 12. An omitted `sliced` value means false. Additional properties are rejected. `readOnlyHint` describes the operation to clients. The explicit public setting controls access.

```python
import os

import uvicorn
from starlette.responses import HTMLResponse
from agentgate_connect import AgentGateway, agent_head_tags, agent_notice

port = int(os.getenv("PORT", "8010"))
gateway = AgentGateway(
    name="Example Bakery",
    url=f"http://127.0.0.1:{port}",
    surfaces={"a2a": False},
)


@gateway.route("GET", "/")
async def home(request):
    head = agent_head_tags(gateway, absolute=True)
    notice = agent_notice(gateway, absolute=True)
    return HTMLResponse(
        f"<!doctype html><html><head>{head}</head><body>"
        "<h1>Example Bakery</h1>"
        f"<p>Connect at <a href='/mcp'>http://127.0.0.1:{port}/mcp</a></p>"
        "<a href='/.well-known/mcp-server-card.json'>MCP tool card</a>"
        f"{notice}</body></html>"
    )


@gateway.tool(
    "quote_cart",
    description="Price a pickup order without reserving stock.",
    public=True,
    annotations={"readOnlyHint": True, "destructiveHint": False},
    input_schema={
        "type": "object",
        "properties": {
            "quantity": {"type": "integer", "minimum": 1, "maximum": 12},
            "sliced": {"type": "boolean"},
        },
        "required": ["quantity"],
        "additionalProperties": False,
    },
)
async def quote(args, ctx):
    cents = int(args["quantity"]) * 1000
    return {
        "content": [{"type": "text", "text": f"Estimated total ${cents // 100}.00."}],
        "structuredContent": {
            "totalCents": cents, "currency": "USD", "sliced": args.get("sliced", False)
        },
    }


if __name__ == "__main__":
    uvicorn.run(gateway, host="127.0.0.1", port=port, proxy_headers=False)
```

The decorator registers the function at import time. The function receives a validated dictionary and a `CallContext`. It returns both a text part for a conversational client and structured data for a client that handles currency. The main guard lets you import `gateway` into another ASGI process without starting a second server.

### Validate the configuration

This example preserves the socket peer in Uvicorn. Configure [trusted proxy handling](native-identity.md#pick-the-correct-quota) once at the boundary where you control the forwarding headers.

Python checks the names of policy settings when you construct the gateway or declare a tool. This catches a misspelled limit or access rule before you serve requests.

| Location | Names to use |
| --- | --- |
| Each entry in `keys` | `key`, optional `name` and `scopes`. An omitted `scopes` grants all scopes to that key. |
| `gateway.tool` | `public=True` or a nonempty `scopes` list, `requires_approval`, `timeout_ms`, `input_schema`, `output_schema`, `parse_input`. Use `_meta` for application metadata. |
| `gateway.resource` and `gateway.prompt` | `scopes` for access, `mime_type` on a resource and `arguments` on a prompt. Omitting scopes allows any caller with access to the endpoint. |
| `a2a` | `on_message`, `on_get_task`, `on_cancel_task`, `task_owner`, `scopes`, `store`, `skills`, `provider`, `documentation_url`, `version` and `public`. |
| `SpendBudget` limit dictionaries | `currency`, `decimals`, `windowSeconds`, `perOperation` and `perWindow`. These dictionary keys keep their wire spelling. |

For example, `{"currency": "USD", "decimals": 2, "perWindow": 5000, "windowSeconds": 3600}` caps reservations at $50 in the configured hour. The amounts are integer minor units. `per_window` is rejected.

## Start the server

```sh
python bakery.py
```

Leave the server running. In a second terminal, open the catalog at `http://127.0.0.1:8010/.well-known/ai-catalog.json` and the connection card at `http://127.0.0.1:8010/mcp/server-card`. The card advertises `http://127.0.0.1:8010/mcp`. The example leaves A2A disabled until you have an agent skill to expose. If `PORT` is set, substitute its value for `8010` throughout.

## Quote a cart

Save this request as `quote.json` in your second terminal's working directory.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "quote_cart",
    "arguments": { "quantity": 2, "sliced": true }
  }
}
```

```sh
curl -sS -H "Content-Type: application/json" -H "Accept: application/json" --data-binary "@quote.json" http://127.0.0.1:8010/mcp
```

On Windows PowerShell, use `curl.exe`. The response has `result.structuredContent.totalCents = 2000`, `currency = "USD"` and `sliced = true`. Try a quantity of `13` or `"2"`. Both give JSON-RPC error `-32602` before the price function runs. This example sends a single request to a gateway that accepts stateless requests. A general MCP client should negotiate the revision and respect any session ID it receives.

## Inspect with Python Doctor

In the second terminal, activate the same virtual environment and run the installed command.

```sh
agentgate-doctor-py http://127.0.0.1:8010 --disable a2a --expect-tools quote_cart --json
```

Inside an async test you can use `await Doctor(expect_tools=("quote_cart",), disable=("a2a",)).check(url)`. Use `python -m agentgate_connect` in place of the console command if the environment's scripts directory is outside your PATH.

Look for exit code `0`, `assessments.connection.outcome` equal to `"ready"` and `toolCalls` equal to `0`. Doctor follows discovery and lists the tool. The preceding curl request is what runs the quote. The home page includes generated head tags, a visible endpoint and links to the catalog and tool card so a reader can find them without JavaScript.

Use the full bakery example below to add negotiated Markdown, guides, a scoped stock tool and an A2A skill. Stop this server with Ctrl+C when finished.

## Mount it in an existing application

- Create one gateway during application startup. ASGI middleware can route matching request paths to the gateway and send all others to the existing app. Keep `scope["path"]` and `base_path` consistent. Check the connection card after configuring a proxy prefix.
- Register resources with `@gateway.resource` and prompts with `@gateway.prompt`. Give private entries explicit `scopes`. For tools remove `public=True` before requiring scopes.
- Use async database clients inside handlers. For blocking libraries move the call off the event loop and pass a real deadline downstream. Inspect `ctx.principal` for identity and `ctx.canceled` for cancellation.
- Use `MemoryStore` for a single-process test. A separate Uvicorn worker has its own memory. Supply a shared `state` store for approval, OAuth or order workflows that may cross workers.

[The complete Python example](../sdks/python/examples/gateway.py) also shows a progress notification, a window for pickup questions and conditional WebMCP loading.

For deeper configuration, see [identity and limits](native-identity.md), [parsers, hooks and timeouts](native-tools.md), [site discovery](native-discovery.md) and the [SDK comparison](language-reference.md). The [private service option](connect.md) is useful when a separate process owns your public routes.

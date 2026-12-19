# Mentor Kitchen Supply remote MCP demo

Open the [catalog](https://agentgate-mentor-catalog.vercel.app/) and select **Copy URL**,
or paste `https://agentgate-mentor-catalog.vercel.app/mcp` into your MCP client.
Choose **Streamable HTTP** and connect without an account or API key.
Use a desktop or server-side client. If your inspector runs in a browser
on another site, choose its local proxy mode. The catalog allows direct
browser requests only from its own origin and `https://bdbrown4.github.io`.

List the tools to see these three read-only operations.

| Tool | Example input | What to expect |
| --- | --- | --- |
| `list_categories` | `{}` | Categories with counts totaling 12 |
| `search_products` | `{"query":"olive oil"}` | One matching product |
| `get_product` | `{"id":"olive-oil"}` | A $12.99 bottle with 8 in stock |

The [connection card](https://agentgate-mentor-catalog.vercel.app/mcp/server-card) gives
clients the endpoint and protocol versions. The
[tool card](https://agentgate-mentor-catalog.vercel.app/.well-known/mcp-server-card.json)
lists the input schemas. WebMCP exposes the same three tools.

The [browser shop](../showcase/README.md) shares the
[catalog fixtures and tool definitions](../showcase/catalog.ts) but uses its own
inventory for simulated orders. The public catalog keeps stock fixed and omits
image paths. Use the shop to try quotes, checkout, chat and sample accounts.

## Local review

Run `npm ci` at the repository root with Node 22.6+ and start `npm run catalog:serve`.
Open [the local page](http://127.0.0.1:8791/) or connect your MCP client to
`http://127.0.0.1:8791/mcp`. In a second terminal run the following checks.

```sh
npm run catalog:verify -- http://127.0.0.1:8791
npm run catalog:build
npm ci --prefix demo/hosted/out/catalog --ignore-scripts
node demo/hosted/check-build.mjs
```

The verifier first runs Doctor with zero tool calls. It checks all three assessments,
both connection card paths, the tool card and WebMCP. It then connects the v1 and v2
MCP clients and exercises each read-only tool and the unknown-product error.
The build check imports the separate deployment project and exercises its pinned
npm package. Update the manifest and lock in [deploy](deploy/) together when
upgrading the deployed SDK. The public demo can stay on a released version
while work on the SDK continues.

## Operations

Deploy only `demo/hosted/out/catalog` to a dedicated Vercel Hobby project.
Keep paid spend at $0. Use the project's managed HTTPS domain and automatic
system environment variables. Set `CATALOG_HOST` to the exact hostname only
when adding an approved custom domain. Check the production alias first.
Leave deployment protection in place for previews.

```sh
cd demo/hosted/out/catalog
vercel project inspect
vercel deploy --prod
```

Confirm the selected project and account before deploying. From the repository
root, run `npm run catalog:verify -- https://agentgate-mentor-catalog.vercel.app` and
test **Copy URL** in the browser. The verifier takes the origin without `/mcp`.

The [adapter](vercel.ts) accepts only configured hostnames. Each Node worker
serves stateless HTTP requests. Legacy initialization returns a negotiated
protocol version without a session ID. No long-lived GET event streams are
opened. A POST can return a finite SSE response. Clients can continue across
cold starts without session affinity. The catalog caps each message at 16 KiB,
accepts a single RPC per request, and limits each worker to 32 active handlers
and 120 requests per minute per client address. Those quotas are local to the
worker. They reset on restart. The body read has a 10-second deadline and
the platform function has a 15-second maximum.

The application uses Vercel's client address header only for in-memory
rate limits. It adds no request logging or analytics. Use the platform's
aggregate traffic, latency, error and usage views for monitoring and check
`/health` for liveness. Platform request logs have their own retention.
Keep payloads fictional. Do not enable log drains containing request details,
cookies, arguments or results.

If the health check or client tests fail after a change, roll back to the
last verified production deployment in the project dashboard and verify
again. On first deployment, withhold the Pages links until verification
succeeds. Remove the links and pause the project if the service needs to
stay offline. The browser shop works independently. Publishing a registry
entry is a separate decision.

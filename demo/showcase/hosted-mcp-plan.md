# A hosted MCP demo for external clients

**Proposed.** The [browser demo](README.md) runs in one tab. The hosted demo
would give readers a real Streamable HTTP URL to paste into an MCP client.
They could search the fictional shop and check a price without signing in.
No public endpoint has been provisioned.

## Build a separate catalog service

1. Extract the 12 product fixtures and lookup functions from [gateway.ts](gateway.ts).
   Give the storefront its own mutable copy for simulated orders. Give the
   hosted service an immutable snapshot. Serve any referenced images on the
   new origin or omit the image field.
2. Create a dedicated `createAgentGateway` configuration. Register only
   `search_products`, `get_product` and `list_categories` with `public: true`
   and read-only annotations. Set `surfaces.a2a` to `false`. Leave the shop
   API, console, chat, OAuth, sample keys, quotes, orders and payments out of
   this service. The generated `/webmcp.js` must expose the same three tools.
3. Set `site.url` to the approved HTTPS origin and give the server its own
   name and version. Enable [agent guides](../../docs/guides.md) and use
   `markdownPage` at `/` to negotiate HTML and Markdown. Include the full
   `/mcp` URL near the top, a sample lookup and a link back to the interactive
   shop. Use `agentHeadTags` and `agentDiscoveryHeaders` with the same page
   settings so the HTML and HTTP links agree.

## Operate within a budget

Choose a host and agree on a spend limit before provisioning. Start with
one Node worker behind TLS. Preserve the public host, MCP headers and
unbuffered event streams. [Sessions live in the worker](../../docs/deployment.md),
so test reconnection after a restart and require session affinity before
adding replicas.

Cap request size, concurrent streams, request duration and traffic per
client. Trust forwarded addresses only from a controlled proxy. Limit
browser origins to the intended clients. Monitor `/health`, request counts,
latency, throttling, errors and spend. Keep aggregate metrics only. Exclude
addresses, headers, arguments, results and session IDs from retained logs.

## Verify before linking from GitHub Pages

Run these checks on staging, then repeat them on the approved public origin.
Set `DEMO_ORIGIN` to the HTTPS origin for each run.

```sh
npx @bdbrown4/agentgate doctor "$DEMO_ORIGIN" --front-door --domain-root --disable a2a --expect-tools search_products,get_product,list_categories --json
```

- Require a clean [Doctor report](../../docs/doctor.md) with all three
  assessments passing and zero business tool calls. Follow
  `/.well-known/ai-catalog.json` to
  `/mcp/server-card`. Both that connection card and its
  `/.well-known/mcp/server-card.json` alias must point at the hosted `/mcp`.
- Adapt the [v1](../../test/independent-clients.test.ts) and
  [v2](../../test/mcp-v2-client.test.ts) client tests to connect anonymously.
  Compare the exact `tools/list` set with `/.well-known/mcp-server-card.json`
  and the three allowed names. Doctor checks for required names only.
- Call each lookup separately. Verify that `get_product` for `olive-oil`
  returns $12.99 and stock 8 even after a simulated order in the browser.
  Check that an unknown product gives a clear tool error.

Once these checks pass, add a **Connect an external client** link and copyable
endpoint to the shop and console. Keep the browser example card clearly
labeled. Roll back by removing the link and restoring the previous healthy
service revision or disabling the host. The browser demo works independently.
This rollout requires no npm release. Registry submission is a separate decision.

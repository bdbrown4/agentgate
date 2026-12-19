# Next.js

A catch-all App Router route can serve the whole gateway. Mount it under `/agent` so the rest of your application keeps its existing pages and APIs.

## Create the server module

Install `@bdbrown4/agentgate` in the Next.js project. Put the [quickstart configuration](/docs/quickstart/) in `agentgate.config.ts` next to your `app` directory. Change its final line to the following declaration.

```ts
export const gateway = createAgentGateway({
  ...library,
  site: {
    ...library.site,
    url: process.env.LIBRARY_PUBLIC_ORIGIN ?? 'http://localhost:3000',
  },
  basePath: '/agent',
});
```

Set `LIBRARY_PUBLIC_ORIGIN` to your production HTTPS origin before building and deploying. Omit `/agent` from that value. The gateway appends the prefix when generating endpoint URLs. Keep the module on the server and leave credentials in server-only environment variables.

## Export the route handlers

Create `app/agent/[...path]/route.ts`. The same relative import works with `src/app` when the config file is in `src`.

```ts
import { nextHandlers } from '@bdbrown4/agentgate/next';
import { gateway } from '../../../agentgate.config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const { GET, HEAD, POST, DELETE, OPTIONS } = nextHandlers(gateway);
```

The adapter passes each request through unchanged. Avoid parsing `request.json()` first. GET and HEAD serve discovery documents. POST carries calls, OPTIONS handles preflight and supported session-aware MCP clients can use DELETE to end a session.

## Connect the rest of the site

The routes now live below `/agent`, including `/agent/.well-known/ai-catalog.json` and `/agent/webmcp.js`. Add visible links on a server-rendered page with the public guide URL. For browser registration, set the [managed loader](/docs/webmcp/) source to `/agent/webmcp.js`.

```tsx
export function AgentLinks() {
  return (
    <nav aria-label="Agent resources">
      <a href="/agent/agents">Agent guide</a>
      <a href="/agent/agents.md">Read as Markdown</a>
    </nav>
  );
}
```

The [Next.js example](https://github.com/bdbrown4/agentgate/tree/main/examples/next) also adds HTTP discovery headers to the homepage.

## Publish discovery at the domain root

Clients starting with a bare domain may request the catalog or connection card directly under `/.well-known/`. The catch-all above only receives requests under `/agent`. If you control the domain, map these two public documents at the host or reverse proxy. Pass the mounted path to the gateway on GET and HEAD.

| Public path | Mounted path |
| --- | --- |
| `/.well-known/ai-catalog.json` | `/agent/.well-known/ai-catalog.json` |
| `/.well-known/mcp/server-card.json` | `/agent/.well-known/mcp/server-card.json` |

Keep the catalog’s link to `/agent/mcp/server-card` and the card’s remote URL at `/agent/mcp`. The slash alias returns the same connection details. The hyphenated `/agent/.well-known/mcp-server-card.json` has caller-specific tool data and needs its own private cache policy. If you use [anonymous document rendering](/docs/public-documents/), select both `mcp-connection-card` and `mcp-connection-alias`.

## Verify your production build

Run your usual Next.js build and start commands. Verify the local origin in a second terminal, adjusting the port to match your server.

```sh
curl -sSI http://localhost:3000/agent/agents.md
curl -sS http://localhost:3000/agent/mcp/server-card
curl -sS http://localhost:3000/agent/.well-known/mcp/server-card.json
curl -sS http://localhost:3000/agent/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Expect a Markdown content type, two identical cards pointing to `/agent/mcp` on the correct host and a tool list containing `get_hours`. If the card includes the prefix twice, check `site.url`. Test the two public paths through the production domain as well if you added root mappings. A static HTML export cannot serve the POST route. Deploy a server runtime and review [shared state](/docs/multi-instance/) for horizontally scaled applications.

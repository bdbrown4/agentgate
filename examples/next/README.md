# Next.js example

An App Router project whose todo app doubles as an agent gateway, mounted at `/agent`.

From the repository root, build the local npm package and install both
consumer examples. The tarball in `examples/artifacts/` is generated locally.

```bash
npm ci
npm run pack:examples
npm run pack:examples:check
cd examples/next
npm run dev        # http://localhost:3100
```

Open http://localhost:3100 and follow the links, or:

```bash
curl -s http://localhost:3100/agent/llms.txt
curl -s http://localhost:3100/agent/agents.md
curl -s http://localhost:3100/agent/agents -H 'accept: text/markdown'   # negotiated
curl -s -X POST http://localhost:3100/agent/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"add_todo","arguments":{"title":"Ship it"}}}'
```

The magic is `app/agent/[...path]/route.ts`: a catch-all route that hands every
request to the gateway, which does its own routing under `basePath: '/agent'`.
The homepage renders `agentNotice(gateway)` and `next.config.ts` adds the
discovery `Link`/`Vary` headers for the guides the gateway serves.

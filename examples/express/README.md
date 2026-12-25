# Express example

A one-file Express app that is also a complete agent gateway.

From the repository root, build the local npm package and install both
consumer examples. The tarball in `examples/artifacts/` is generated locally.

```bash
npm ci
npm run pack:examples
npm run pack:examples:check
cd examples/express
npm start          # http://localhost:8788
```

The homepage demonstrates host-page discovery: it merges `Link`/`Vary` headers
with `agentDiscoveryHeaders`, renders `agentHeadTags` into `<head>` and an
`agentNotice` in the body. The gateway itself serves generated guides at
`/agents`, `/agents.md` and a rich `/llms.txt` (try `/agents` with
`Accept: text/markdown`).

Try it:

```bash
curl -s http://localhost:8788/llms.txt
curl -s http://localhost:8788/agents.md
curl -s -X POST http://localhost:8788/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"add_todo","arguments":{"title":"Ship it"}}}'
```

The gateway handles every route itself; Express just gives it a port.

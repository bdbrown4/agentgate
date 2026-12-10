# Express example

A one-file Express app that is also a complete agent gateway.

```bash
npm install
npm start          # http://localhost:8788
```

Try it:

```bash
curl -s http://localhost:8788/llms.txt
curl -s -X POST http://localhost:8788/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"add_todo","arguments":{"title":"Ship it"}}}'
```

The gateway handles every route itself; Express just gives it a port.

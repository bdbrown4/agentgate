# What leaves your machine

AgentGate is a library you run. It has no telemetry, no phone-home, no
accounts and no analytics. Here is exactly what it does send, and where.

## Outbound network calls

| When | Where | What is sent |
| --- | --- | --- |
| An MCP/A2A client calls your gateway | nowhere - inbound only | - |
| Your tool handler / A2A handler calls something | whatever your code calls | your code's choice, not AgentGate's |
| OpenAPI import executes an imported tool | the API's `baseUrl` (or your override) | the request you configured, plus `upstreamAuth` / `headers` - never the calling agent's token |
| OAuth `onAuthorize` with a CIMD `client_id` | that client's metadata URL | a GET for the client metadata document - off by default, only sent when enabled with `allowClientMetadataDocuments: true` |
| OAuth token validation against an external IdP | the `authorizationServer` you configured | only what your `authenticators` send |
| The demo’s optional model-backed chat | SubQ API | Conversation when configured with a model key. The public Pages demo defaults to local keyword search. |
| Federated MCP and A2A services | Operator-configured destinations | Upstream discovery and calls for the selected integrations. See [federation](federation.md) for restrictions. |
| Doctor website checks | The site you specify and permitted discovery destinations | [Discovery, handshake and listing requests](doctor.md). No business tools run. |
| Doctor with `--stdio` | The local server you start with your permissions | Doctor sends handshake and listing requests by default. [Functional cases](doctor.md#run-functional-cases-over-stdio) send the authorized tool names and arguments. Expected values stay in Doctor for comparison. The server can contact other services even at startup. |
| Doctor with `--registry` | `registry.modelcontextprotocol.io` | One anonymous lookup of the server name you supplied. No site headers or tool calls. [Registry export and validation](mcp-registry.md) in AgentGate read local files offline. |
| The whole-corpus example (`demo/contextmax/`, not the library) | SubQ API | the entire corpus you point it at plus your question, on every ask - that is the design; keep non-public corpora off the API |

The SDK has no built-in analytics service. Review your configured transports,
application callbacks and storage providers before deploying.

## Inbound data

- Requests are handled in memory; nothing is written to disk unless your
  `StateStore` writes it (SQLite file, database, Redis).
- `onEvent` hands you structured audit events; what you do with them is
  yours. They carry method, path, status, duration, tool name, principal
  name and ids - never credentials or tool arguments.

## Credentials

- API keys live in your config (read them from the environment - never
  commit them).
- They are compared by SHA-256 digest in constant time and never echoed,
  logged or included in responses.
- The calling agent's credential is never forwarded upstream.

## What the demo/showcase does

The [showcase](https://bdbrown4.github.io/agentgate/demo/) routes its shop
and protocol requests inside the browser. Chat uses local keyword matching
by default. Self-hosted copies can configure an inference client or proxy.
Use sample data in the demo.

## Data boundaries for agent clients

Tool lists are filtered by caller. Resources and prompts are separate
registries. Do not put private data in their descriptions or assume a
tool’s scopes also apply to them. Restrict access at your application boundary.

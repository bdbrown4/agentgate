# What leaves your machine

You run the SDK in your own application. It requires no AgentGate account
and sends no usage data to AgentGate. All five gateways offer optional
[MCP operation counts](mcp-analytics.md). You choose whether to enable
them, where to send increments and how long to keep them.

## Outbound network calls

| When | Where | What is sent |
| --- | --- | --- |
| An MCP or A2A client calls your gateway | Your application | An inbound request. Your configured handlers, identity services, stores and logging callbacks can make additional requests. |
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

## What your application records

| Source | What it can include | Where it goes |
| --- | --- | --- |
| [HTTP counters](public-documents.md#anonymous-counts) | Requests by route and HTTP result | Your configured counter and callback |
| [MCP counters](mcp-analytics.md) | UTC hour, method, protocol, source category, outcome and count | A process-local snapshot and your optional callback |
| TypeScript `onEvent` | Request path, status, duration, tool or agent name, approval ID and outcome, depending on the event | Your audit handler |
| [Transaction journal](transactions.md#storage-and-rollout) | Claim key, binding, route, status and receipt reference | The store you supply, with no automatic expiry |

The MCP callback omits tool names, arguments, results and identifiers.
The optional source classifier can see the request. Read only the marker
you need, and avoid adding request context to exported counts. Use opaque
receipt references and keep credentials and payment links out of labels.

Review your application logs, provider logs and exception handling separately.
The SDK’s counter format cannot constrain what those systems collect.
[Contract tests](contract-testing.md) invoke the adapters you supply. Use
disposable data and offline payment fixtures to keep test requests local.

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

The published documentation and hosted catalog have their own
[aggregate usage counters](../demo/hosted/README.md#private-adoption-counts).
Those counters stay separate from applications that install an SDK.
Running [hosted Doctor](doctor.md#run-a-hosted-check) sends the target URL
to the checker. Use the local CLI for private sites.

## Data boundaries for agent clients

Tool lists are filtered by caller. [Resources and prompts](permissions.md#resources-and-prompts)
have their own optional scopes and are public to callers with endpoint
access by default. Assign scopes to each private resource and prompt.
Enforce record ownership in the handler.

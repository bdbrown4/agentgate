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
| The demo's chat feature (`brain.ts`, `demo/` only - not the library) | SubQ API | the conversation, when you set `SUBQ_API_KEY` |
| The whole-corpus example (`demo/contextmax/`, not the library) | SubQ API | the entire corpus you point it at plus your question, on every ask - that is the design; keep non-public corpora off the API |

No other request is made by AgentGate itself. Nothing is sent to the
AgentGate authors, to subq.ai, or to any third party.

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

The showcase at <https://bdbrown4.github.io/agentgate/> runs entirely in your
browser - no server sees your session. If you paste a model key into the
static chat it stays in your browser. The deployed demo makes no calls out
except to the model API you configure.

## Data boundaries for agent clients

Agents that talk to your gateway see only what you expose: public discovery
documents, and the tools/resources/prompts their credential may list. Per-
caller filtering means one agent never sees another's tools.

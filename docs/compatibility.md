# Protocol compatibility

The [protocol adoption policy](protocol-adoption.md) explains how we choose
integrations. This page records the clients and revisions we test. See the
[payment matrix](payments.md#capability-matrix) for ACP, AP2 and MPP, and
[feature maturity](support.md) for API stability and upgrade commitments.

## AgentGate Connect

Each SDK can host its own public HTTP gateway and run its own Doctor. The
[SDK reference](language-reference.md) maps the TypeScript entry points to
the Python, .NET, Go and Rust APIs. This comparison covers Connect **1.4.0** and TypeScript **4.4.0**.
The language versions, application interfaces and release schedules differ.
The following comparisons use the same checkout and local fixtures.

| Comparison | Evidence |
| --- | --- |
| [Read-only contracts](contract-testing.md) | [Installed runners](../connect/contract-conformance.py) check immediate structured MCP, browser WebMCP and A2A 1.0 data responses. [The fixture](../connect/contract-host.mjs) uses Chromium with a test registration provider and injects incorrect results and state changes. |
| [Transaction contracts](transactions.md) | [Mixed workers](../connect/transaction-conformance.py) exchange claims in SQLite, PostgreSQL and Redis. [Protocol fixtures](../connect/transaction-protocols.py) also check route-specific payment rules. |
| [MCP connection analytics](mcp-analytics.md) | The [shared test](../connect/mcp-analytics-conformance.py) checks 23 HTTP requests against an independent set of expected increments. [Cancellation cases](../connect/cancel-conformance.py) cover 30 interruption scenarios per language. |
| Embedded public gateways | The [wire contract](../connect/gateway-conformance.py) covers discovery, scoped tools, resource and prompt visibility, sessions, revisions, event streams, errors, WebMCP and A2A. It also [replays](../connect/guide_wire.py) the 13 requests from [Trace a live quote](native-protocols.md) and checks the 1 MiB request limit on fixed-length and chunked bodies. |
| Discovery defaults | The [card comparison](../connect/card-conformance.py) checks 208 responses per SDK for an empty configuration and custom identities, Unicode descriptions, revision lists, instructions and skills. Each package reports its own version unless the host sets one. |
| Independent MCP and A2A clients | The [client tests](../connect/client-interop.mjs) use the official JavaScript clients against all five [live local processes](../connect/client-interop.py). Both MCP client generations list tools, resources and prompts, call a compact and a full quote, and verify access with and without a key. Both A2A client modes resolve the card and consume single and streamed replies. |
| Website and stdio Doctors | The [report matrix](../connect/doctor-matrix.py) compares the five engines on identical responses. The [advanced suite](../connect/doctor-advanced.py) checks UCP, media types, redirects, credential boundaries and cross-runtime baselines. |
| [Search quality](search-quality.md) | The [shared search checks](../connect/doctor-search.py) compare the recorded ID sets and rankings with a fixed oracle, test positive and negative controls, check redaction and count actual local MCP calls. |
| Every Doctor against every public gateway | The [pairing test](../connect/gateway-matrix.py) checks three caller or surface configurations for all 25 pairs. |
| Optional two-process hosting | The [private bakery contract](../connect/contract.json) covers anonymous and scoped calls across all gateway and service combinations. A service token identifies the gateway to the private application. |
| Application code | The [guide checks](../connect/doc-snippets.py) build the examples from Markdown. The first-server exercises run a real quote, reject invalid inputs and verify the result of a separate Doctor inspection. The [OAuth exercise](native-oauth.md) registers, exchanges and rotates a test grant over loopback. The [state exercise](native-operations.md) reopens SQLite and verifies a reconciled operation. |
| Interrupted operations | The [payment tests](../connect/payments-conformance.py) interrupt evidence writes before and after the provider boundary, including a lost acknowledgement. [Python](../sdks/python/tests/test_interruption.py) and [Rust](../sdks/rust/src/payments/engine.rs) tests drop a request after a simulated commit. The [approval tests](../connect/approval-conformance.py) mix deadlines, revoke and replace requests and migrate numeric counters. |
| Shared state | The [package workflow](../.github/workflows/connect.yml) runs concurrent clients with memory, SQLite, Redis and PostgreSQL. Tests check expiration, ownership, idempotency, code redemption, approvals and task access. |

The [0.3 AgentSkill schema](https://a2a-protocol.org/v0.3.0/specification/#554-agentskill-object) and the [current specification](https://a2a-protocol.org/latest/specification/#445-agentskill) require an array of tags for each skill. A skill declaration may omit `tags` locally. Both Agent Card formats then emit `tags: []`. The client tests cover this case because strict clients can reject the whole card before sending a message.

Browser JavaScript is delivered to the browser by each SDK. Test the browser’s
provider support independently. Server-side WebMCP code generation does not
make an unsupported browser register tools. The [browser fixture](../connect/browser-conformance.py)
supplies controlled providers for repeatable tests.

These tests do not establish independent adoption, production capacity or
certification by an external platform. Run real integration tests against
your own data, identity provider, proxy, browser and payment sandbox.

## AgentGate 3.9 shopping

The experimental [UCP integration](ucp.md) targets the 2026-08-25
shopping schemas and offers REST and MCP bindings. Local tests compare
catalog results across both. Merchant callbacks run against fixtures.
Google Merchant Center eligibility and provider acceptance are separate.

## AgentGate 3.7 connection card alias

When MCP and the AI Catalog are enabled, `/.well-known/mcp/server-card.json`
serves the same connection card as `/mcp/server-card`. Clients can read
either path directly. The catalog still links to `/mcp/server-card` by
default. Both paths share the public cache policy and carry no tool names.
The hyphenated `/.well-known/mcp-server-card.json` remains a separate
caller-specific tool card with `private, no-store` caching.

The [catalog tests](../sdks/typescript/test/ai-catalog.test.ts) check mounted paths and
custom card URLs. The [adapter tests](../sdks/typescript/test/adapters.test.ts) cover GET
and HEAD, and the [cache tests](../sdks/typescript/test/card-cache.test.ts) cover requests
with and without credentials. For a gateway under a prefix, route the
domain-root catalog and slash alias explicitly if you want clients to find
them from a bare domain. Check for existing routes at those paths before
upgrading. Hosts using [anonymous rendering](public-documents.md) can
include `mcp-connection-alias` in their document allowlist.

## AgentGate 3.2 federation

The [controls tests](../sdks/typescript/test/federation-controls.test.ts) exercise live
disablement, local operation and exchange events. The [HTTPS tests](../sdks/typescript/test/federation-https.test.ts)
use simulated sockets to check transport setup, abort handling and streaming.
The optional origin list selects the Node HTTPS transport. Deployments
using custom service bindings can use monitoring and the switch separately.

The [federation tests](../sdks/typescript/test/federation-interop.test.ts) use independent
HTTP servers for inventory and pickup. They exercise MCP `2025-11-25` and
`2026-07-28`, A2A 0.3 and 1.0, and local and delegated tasks sharing a
gateway. The outbound adapters support named MCP tools and A2A JSON-RPC
messages, task polling and cancellation. See the [federation guide](federation.md)
for streaming limits, access rules and deployment requirements.

## AgentGate 3.0 compact results

The [official client tests](../sdks/typescript/test/compact-client.test.ts) exercise the
v1 and v2 MCP clients over loopback Streamable HTTP with protocol versions
`2025-11-25` and `2026-07-28`. Both clients read the generated schemas and
instructions, request full and compact replies and check the JSON using
Ajv 2020. The tests also cover invalid modes, invalid full results and
the text copy of each compact result.

## Matrix

| Protocol | Version | Served | Verified with | Status |
|---|---|---|---|---|
| MCP | `2025-11-25` | yes | official `@modelcontextprotocol/sdk` 1.32.2 | [Full and compact results](../sdks/typescript/test/compact-client.test.ts), [public catalog and authenticated quote](../sdks/typescript/test/independent-clients.test.ts) |
| MCP | `2025-06-18` | yes | HTTP fixtures | [Legacy handshake](../sdks/typescript/test/mcp-v2-client.test.ts) and [end-to-end tests](../sdks/typescript/test/e2e.test.ts) |
| MCP | `2025-03-26`, `2024-11-05` | yes | - | served for backward compatibility; no independent client run |
| MCP | `2026-07-28` (newest) | yes | official `@modelcontextprotocol/client` 2.5.0 (the v2 line; dev dependency) | verified: `server/discover`, `tools/list`, `tools/call` and a multi-step MRTR approval journey, plus header/`_meta` negative cases and a v1 client on the same gateway (`sdks/typescript/test/mcp-v2-client.test.ts`) |
| A2A | `1.0` with `A2A-Version: 1.x` | yes | official `@a2a-js/sdk` 1.3.0 client | Card negotiation, `SendMessage`, `SendStreamingMessage` and `GetTask` in [client tests](../sdks/typescript/test/independent-clients.test.ts) |
| A2A | `0.3.0` (legacy card at `/.well-known/agent.json`) | yes | official `@a2a-js/sdk` 1.3.0 (legacy compat client) | verified: `message/send` and `tasks/get` |
| WebMCP | Community Group draft and earlier Chrome API | script served | Chromium with a test provider, plus five Chrome builds with experimental APIs enabled | registered tools called `/mcp`. See [browser results](#webmcp-browser-results) for metadata limits. |
| AI Catalog | `0.9` by default | yes | [Document tests](../sdks/typescript/test/ai-catalog.test.ts) | Generated entries and service links. Check that your intended client follows them. |

## How the journeys were driven

The independent client runs use the following tools. The matrix identifies
revisions covered only by local fixtures or served for compatibility.

- MCP: `Client` + `StreamableHTTPClientTransport` (`sdks/typescript/test/independent-clients.test.ts`),
  and the v2 client `@modelcontextprotocol/client` 2.5.0 against `2026-07-28`
  (`sdks/typescript/test/mcp-v2-client.test.ts`).
- A2A: `ClientFactory` + `JsonRpcTransportFactory` with `legacyCompat: { enabled: true }`
  (`sdks/typescript/test/independent-clients.test.ts`).
- WebMCP automation loads `/webmcp.js` with a [test registration provider](../connect/browser-conformance.mjs)
  and calls the gateway over HTTP. This checks the bridge independently of browser rollout.
- Declarative WebMCP in 2.2 was tested separately in Chrome 159.0.8154.60
  with experimental WebMCP enabled. A real browser tool invocation filled
  the fields, accepted shopper edits, waited for submit and disappeared on
  navigation. The schema showed descriptions and limits but omitted titles.
  This result does not imply that the API is enabled by default.

Both SDKs are dev dependencies only; the core has zero runtime dependencies.

## WebMCP browser results

On December 27, 2026, the [local bakery example](native-protocols.md) ran with the released TypeScript 4.3.0 and Python, .NET, Go and Rust 1.3.0 packages. Each gateway returned 2,000 cents for two sliced loaves in all five browser builds. The fixture used structured results and made no purchase. These were opt-in browser experiments.

| Browser and feature | How we called the tool | What the browser showed |
| --- | --- | --- |
| Chrome for Testing 146.0.7680.165, `WebMCPTesting` | `navigator.modelContext` registration, `modelContextTesting` invocation by name | Full and compact quotes worked. Explicit unregistration removed both tools. The testing API omitted annotations. |
| Chrome for Testing 149.0.7827.155, `WebMCPTesting` | `navigator.modelContext`, JSON text input | Full and compact quotes worked. Aborting removed the registered tools. |
| Chrome for Testing 152.0.7977.82, `WebMCPTesting` | `document.modelContext`, JSON text input | The registration path changed. The same two quotes and cleanup checks passed. |
| Chrome 159.0.8154.113, `WebMCP` | `document.modelContext.getTools()` and `executeTool` | The quote carried `readOnlyHint: true`. Its declared output schema was missing, though the same browser displayed a schema registered directly. |
| Chrome for Testing Canary 162.0.8241.0, `WebMCPv2` | `new ToolSource(window)` and `tool.execute` | The quote exposed both output variants. Its `effectHint` was `unknown`, even for an explicitly read-only tool. |

In this Canary build a control page without AgentGate still listed the tool after abort. Registering the same name again raised `InvalidStateError`. A full document reload allowed the new registration. Across the five gateways, invoking stale AgentGate tools issued no further MCP requests and ran no local handlers. Test cleanup by observing the calls as well as the visible list.

**TypeScript 4.3.1 and AgentGate Connect 1.3.1.** The [browser regression test](../connect/README.md#webmcp-across-browser-generations) exercises both script loading paths in the same five builds. Chrome 159 exposed the declared output schema and Canary 162 reported `effectHint: 'none'` for the read-only quote. Each of the five gateways returned $20 in full and compact mode with both the managed loader and the standalone script. The table above records the original published versions.

The [WebMCP guide](https://bdbrown4.github.io/agentgate/docs/webmcp/) explains the two discovery paths. The documentation site registers its own search and reading tools directly. Its [browser check](../site/browser-check.mjs) tests those tools separately from the released SDKs.

## Version negotiation

- MCP: the server accepts the versions in `MCP_PROTOCOL_VERSIONS` and falls back
  to the default for unknown ones, per the MCP spec's negotiation rules.
  Send `Accept: application/json, text/event-stream` on POST. Check the response
  type before parsing. AgentGate 2.7 honors quality weights and exclusions.
  When both types have equal weight, a tool call with a progress token and
  explicit SSE support gets a stream. Other calls default to JSON. An
  SSE-only request gets a framed response even without a progress token.
  Notifications receive an empty HTTP 202. If neither response type is
  acceptable, HTTP 406 is returned before dispatch. Invalid JSON receives
  HTTP 400 and JSON-RPC error `-32700`.
- A2A: `A2A-Version` selects the wire format. Without it (or with `0.x`) the
  gateway speaks the 0.3 shapes and serves the 0.3 card; with `1.x` it serves
  the 1.0 card (`supportedInterfaces`) and reads/writes the 1.0 proto-JSON
  shapes (PascalCase methods, `TASK_STATE_*` / `ROLE_*` enums, oneof parts).
  Both formats are handled by the same code path, so ownership, scopes and
  errors are identical.

## Ending a session

MCP streamable HTTP lets a client end its session with `DELETE /mcp` and an
`mcp-session-id` header. The gateway only performs that deletion when
ownership is independently established:

- **Authenticated sessions** (API key, OAuth, or your own verifier): the
  `DELETE` succeeds only for the principal that created the session. Any other
  caller, and any caller with no credentials, gets `404` (or `405` when
  anonymous).
- **Anonymous sessions** (no credential presented): a session id is a shared
  bearer value, so two anonymous callers presenting the same id are
  indistinguishable and there is no independent ownership to verify. The
  gateway refuses the `DELETE` with `405` and the session ends by idle expiry
  instead.

Compatibility consequence: a client that sends `DELETE` for cleanup of an
anonymous session will see `405` instead of `204`. This is allowed by the MCP
spec (servers MAY reject `DELETE`), is safe to ignore, and does not affect the
session's usability - it simply expires on its idle timeout. Clients using
credentials are unaffected.

## Still open

- MCP `2026-07-28` `subscriptions/listen` (the long-lived stream that replaced
  HTTP GET and `resources/subscribe`) is not served; the gateway advertises no
  subscriptions capability and answers GET/DELETE with 405 for modern requests.
- The client tests above use specific libraries and configurations. A
  particular assistant may require manual setup or use the website instead.
  [Rustbelt’s $20 quote](rustbelt-bakehouse.md) records one production
  interaction. Use a [controlled discovery test](https://bdbrown4.github.io/agentgate/docs/discovery/#check-what-a-client-actually-does)
  to evaluate the client you plan to support.

## Upgrading from 2.1 to 2.2

Install `@bdbrown4/agentgate@2.2.0` and rebuild the host. The adapter now
supports HEAD on discovery documents. Hosts implementing their own
`NextRouteHandlers` object can delegate HEAD to the provided handler.
Existing gateway configurations do not enable new counters, content policy,
public CORS, forms, or token estimates. Doctor's additional checks require
explicit flags. The core still has zero runtime dependencies.

1. Share a page description across HTML and HTTP link helpers and supply a
   public renderer. Check [content negotiation](guides.md) on GET and HEAD.
2. Adopt the [storefront helpers](storefront.md) when you have public facts
   and forms to expose. Business validation stays with the host.
3. Choose [documents, signals and measurement](public-documents.md)
   independently. Preserve the host's existing access rules on all other routes.
4. Run [Doctor](doctor.md) against the deployed site, both with your previous
   options and with the optional checks you enabled.

To roll back, revert the host's 2.2 imports, configuration and lockfile together,
then reinstall 2.1.0 and rebuild. These additions require no data migration.
In-memory counters disappear when an instance stops.

## 2.1 metadata corrections

2.1 is backward-compatible: every existing route, option, adapter and default
still works. What changed is what some documents *say*, and one new surface:

- The AI Catalog's MCP entry now points at the standard connection card
  (`/mcp/server-card`, or the host's `mcp.serverCardUrl`), not at the
  caller-specific tool card. A catalog is public and must not send agents to a
  personalized document.
- The MCP tool card (`/.well-known/mcp-server-card.json`) still exists and is
  still per caller with `private, no-store` caching. Its `protocolVersion` is
  now derived from the SDK's supported revisions (`MCP_MODERN_VERSION`, with a
  `supportedProtocolVersions` list) instead of a hard-coded date.
- The standard connection card is public, cacheable (`public, max-age=300`)
  and carries no tool names or counts; it describes the connection only.
- The catalog's llms.txt entry is `text/markdown` (what `/llms.txt` serves),
  and the A2A agent card is served as `application/a2a-agent-card+json` (what
  the catalog declares).

### Adopting 2.1

```bash
npm install @bdbrown4/agentgate@2.1.0
npx @bdbrown4/agentgate check              # your config still loads
npx @bdbrown4/agentgate doctor <site-url>   # after deploy: discovery, cards, MCP
npm test                         # your own suite
```

Opt in only if you want the new surfaces:

- `guides: { agents: true, agentsMarkdown: true, llmsTxt: true }` publishes the
  generated guides (see [guides.md](guides.md)).
- Host pages: call `agentDiscoveryHeaders`, `agentHeadTags` or `agentNotice` in
  your homepage renderer (see [guides.md](guides.md)).
- `mcp.serverCardUrl` points the catalog at a card you publish yourself.

### Rollback

2.1 adds no state and no migrations: rolling back is reinstalling the previous
version.

```bash
npm install @bdbrown4/agentgate@2.0.3
npx @bdbrown4/agentgate check
npm test
```

- Guides disappear if you had just enabled them (their routes are opt-in; your
  own `/agents` and `/llms.txt` pages are untouched either way).
- The catalog's MCP entry goes back to the tool-card URL and its llms.txt type
  back to `text/plain`; nothing reads those fields for you automatically.
- The `serverCardUrl` option is ignored by 2.0.x - remove it if you downgrade
  and your types complain.
- Doctor is a new CLI command: older versions simply do not have it.


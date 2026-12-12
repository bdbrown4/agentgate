# Protocol upgrades: MCP 2026-07-28 and A2A 1.0

> **Design note, not a status page.** The compatibility matrix with what is
> actually served and tested is [compatibility.md](compatibility.md).

agentgate serves MCP `2025-11-25` (the latest released revision; the older
lines stay served for compatibility) and the A2A `1.0` wire format alongside
the `0.3` legacy card. The next revisions are designed for without being
served yet: this document records what would change and why nothing in v0.4
has to be rewritten when they land.

## The invariant

Every piece of gateway state lives in one `StateStore` behind seven
methods (`get`, `set`, `delete`, `incr`, `take`, `list`, `clear`), and
every surface re-reads the registry per request instead of caching at
startup. Protocol revisions change *shapes on the wire* - JSON-RPC
envelopes, header names, capability objects - not where state lives. So a
revision is a new adapter over the same internals, not a new gateway.

## MCP 2026-07-28

What changes for us:

| Area | Today (2025-06-18) | Plan |
| --- | --- | --- |
| Sessions | `Mcp-Session-Id` header, per-session SSE stream | Behind a `McpSessionTransport` interface: the stateless (per-request) mode is the default, the stateful stream is one implementation |
| Elicitation | `elicitation/create` over the request stream | Approval already keys on principal + tool + argument hash in the StateStore - the transport that asks the human is swappable (`InputRequiredResult` first, legacy SSE second) |
| Version negotiation | `initialize` params + `MCP-Protocol-Version` header | One `SUPPORTED_VERSIONS` list per surface; unknown versions get the current error shape |
| Listings | `tools/list` etc. per session | Already registry-backed and read per request, so `listChanged` and revision counters keep working unchanged |

Kept stateless on purpose: a request that arrives with no session is
answered from the registry plus the StateStore (the Streamable HTTP
stateless mode). That is what makes multi-instance deployment work - any
instance can serve any request.

Landed seams in 1.0.0: a session-less POST is already served, the
version list is host-extendable (`mcp.protocolVersions`, newest first),
approval delivery is a consumer-defined channel list (`approvals.channels`)
with the link as the always-present fallback, and OAuth clients can be
metadata documents (CIMD) so any client can integrate without DCR.

## A2A 1.0

**Status: served.** `A2A-Version: 1.x` selects the 1.0 proto-JSON shapes
(`supportedInterfaces` card, PascalCase methods, `TASK_STATE_*` / `ROLE_*`
enums, oneof parts); without the header the 0.3 shapes are unchanged. Both are
handled by one code path (`src/surfaces/a2a-v1.ts` converts at the edges) and
verified with the official `@a2a-js/sdk` client. What remains open is push
notifications.

What changes for us:

| Area | Today (0.2.5) | Plan |
| --- | --- | --- |
| Agent card | `.well-known/agent-card.json`, built per request | One card builder; 1.0 fields are additive, older clients keep the current shape |
| Tasks | `tasks/get`, `tasks/cancel`, owner-checked by `Principal.id` | Task records already live in the StateStore and carry an owner id - the 1.0 task lifecycle maps onto the same records |
| Streaming | `message/stream` SSE + `streamResult` | Same abort plumbing (`ctx.signal`), independent of envelope |
| Push notifications | Not served | A 1.0 addition behind a `PushNotifier` hook; no core state needed |

## What v0.4 already got right

- `Principal.id` is stable across authenticators, so ownership checks do
  not care which protocol or credential produced the request.
- `ctx.signal` aborts on client cancel, disconnect and timeout - both
  protocols' cancellation semantics ride on it.
- Tool inputs accept JSON Schema *or* Standard Schema, so a 2026 schema
  dialect is a converter, not a rewrite.
- The registry is live: whatever a plugin registers after startup appears
  on the next request, in every surface.

## What is explicitly NOT decided

- Which identity provider and which agent clients matter at work (open
  question still waiting on the user).
- Whether approval should default to `InputRequiredResult` when the client
  advertises it, or always fall back to the page link.
- Push notifications for A2A: needed only once someone runs tasks longer
  than a request.

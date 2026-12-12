# Savant handoff

## Gate and tested revision
D1 engineering at `549e6b0`; D1 is `blocked` only on the 5-developer timing study (real people). I1 engineering at `642cc28`; I1 is `blocked` on MCP 2026-07-28 / A2A 1.0 support and on a real target assistant (see `docs/compatibility.md`). A1 is `blocked` at `c5a65e6` only on real Redis/PostgreSQL services (none on this machine), with the exact validation procedure in `docs/multi-instance.md`. T2 ready for review at `bbde17d`; T1 at `fa661cd`; B0 at `380122b`. Next: I1 (or any independent gate).

## Changed files and user-visible behavior
- T1: `access.requireExplicitPolicy` (opt-in), per-caller `tools/list`, public-only discovery, shared `decideToolCall`/`visibleTools`, scoped OpenAPI imports, `docs/migration.md`, examples. Behavior change: discovery no longer lists tools the caller could not call.
- T2: approvals enforce an authenticated human approver (`approvals.authenticateApprover`), a signed form token, single-use atomic decisions (`StateStore.compareAndSet`), revision binding (changed terms supersede), tenant authority, plain-language terms, audit events with ids only. Without `authenticateApprover` the approval page stays open (development only).
- A1: `rateLimit.store` shares quota counters across instances; `createStateTaskStore` persists A2A tasks; `ApprovalGate.revoke`; MCP fails closed when the approval store is unavailable; atomic `compareAndSet` for sqlite/postgres/redis (Lua, only when the client exposes `eval`); `docs/multi-instance.md`.
- D1: the CLI hint names the published package, the starter ships a working read-only tool, `agentgate check` reports configuration without secrets, and the Next consumer fixture builds and serves the gateway.
- I1: the A2A card declares `protocolVersion: 0.3.0` (the legacy line the official SDK supports); a 1.x `A2A-Version` request is rejected with JSON-RPC -32004; `test/independent-clients.test.ts` drives the official MCP and A2A SDKs; `docs/compatibility.md` records the version matrix. Dev-only deps: `@modelcontextprotocol/sdk@1.32.2`, `@a2a-js/sdk@1.3.0`.

## Commands and actual results, including skipped checks
`npm test` at `549e6b0` → 296 tests, 294 pass, 0 fail, 2 skipped. The 2 skipped are the real-service tests in `test/multi-instance-services.test.ts` (`AGENTGATE_TEST_REDIS_URL` / `AGENTGATE_TEST_POSTGRES_URL` not set). `npx tsc --noEmit` → clean. Baseline was 233/233. The WebMCP check ran in a real browser against the demo gateway (tools registered and executed through `/mcp`); no repository test covers it.

## Evidence references and remaining risks
Scorecard: B0 (baseline report), T1 (5 suites), T2 (`test/approval-hardening.test.ts` 10 tests), A1 (`test/multi-instance.test.ts` 9 tests + services suite + docs). Remaining risks: A1's real-service proof and the sticky-session limits (MCP sessions, SSE streams, OAuth grants); reviewer judgement for scores and `verified`.

## Migration or rollback instructions
T1: `docs/migration.md`. T2/A1: `docs/multi-instance.md` (migration and rollback are configuration-only; approval records expire by TTL). Shared-state rollback = remove `state`, `rateLimit.store`, the task store and restart.

## Blocked items, named owner or required role, and exact next action
D1 timing study: give 5 representative developers only the README and record time-to-first-tool-call on their own stacks; pass is every one under 20 minutes. A1 real-service proof: needs a machine with Redis and PostgreSQL (or docker). Run `npm run test:services` with `AGENTGATE_TEST_REDIS_URL` and `AGENTGATE_TEST_POSTGRES_URL` set; see `docs/multi-instance.md`. I1 needs MCP 2026-07-28 and A2A 1.0 implemented (see `docs/protocol-upgrades.md`) and a real target assistant to drive the gateway. Human reviewer owns `verified` and category scores.

## Next independent gate and its first acceptance test
I1 (verify protocol support with independent clients). First acceptance test: a stock MCP client (not our own test client) completes initialize, tools/list and tools/call against the gateway, and a stock A2A client completes the agent-card discovery plus message/send flow. Both now pass with the official SDKs (`test/independent-clients.test.ts`); the next acceptance test is the same journeys under MCP 2026-07-28 and A2A 1.0, then a real assistant.


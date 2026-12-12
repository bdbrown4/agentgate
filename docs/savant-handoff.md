# Savant handoff

## Gate and tested revision
A1 engineering complete at `c5a65e6`; A1 is `blocked` only on real Redis/PostgreSQL services (none on this machine), with the exact validation procedure in `docs/multi-instance.md`. T2 ready for review at `bbde17d`; T1 at `fa661cd`; B0 at `380122b`. Next: I1.

## Changed files and user-visible behavior
- T1: `access.requireExplicitPolicy` (opt-in), per-caller `tools/list`, public-only discovery, shared `decideToolCall`/`visibleTools`, scoped OpenAPI imports, `docs/migration.md`, examples. Behavior change: discovery no longer lists tools the caller could not call.
- T2: approvals enforce an authenticated human approver (`approvals.authenticateApprover`), a signed form token, single-use atomic decisions (`StateStore.compareAndSet`), revision binding (changed terms supersede), tenant authority, plain-language terms, audit events with ids only. Without `authenticateApprover` the approval page stays open (development only).
- A1: `rateLimit.store` shares quota counters across instances; `createStateTaskStore` persists A2A tasks; `ApprovalGate.revoke`; MCP fails closed when the approval store is unavailable; atomic `compareAndSet` for sqlite/postgres/redis (Lua, only when the client exposes `eval`); `docs/multi-instance.md`.

## Commands and actual results, including skipped checks
`npm test` at `c5a65e6` → 288 tests, 286 pass, 0 fail, 2 skipped. The 2 skipped are the real-service tests in `test/multi-instance-services.test.ts` (`AGENTGATE_TEST_REDIS_URL` / `AGENTGATE_TEST_POSTGRES_URL` not set). `npx tsc --noEmit` → clean. Baseline was 233/233.

## Evidence references and remaining risks
Scorecard: B0 (baseline report), T1 (5 suites), T2 (`test/approval-hardening.test.ts` 10 tests), A1 (`test/multi-instance.test.ts` 9 tests + services suite + docs). Remaining risks: A1's real-service proof and the sticky-session limits (MCP sessions, SSE streams, OAuth grants); reviewer judgement for scores and `verified`.

## Migration or rollback instructions
T1: `docs/migration.md`. T2/A1: `docs/multi-instance.md` (migration and rollback are configuration-only; approval records expire by TTL). Shared-state rollback = remove `state`, `rateLimit.store`, the task store and restart.

## Blocked items, named owner or required role, and exact next action
A1 real-service proof: needs a machine with Redis and PostgreSQL (or docker). Run `npm run test:services` with `AGENTGATE_TEST_REDIS_URL` and `AGENTGATE_TEST_POSTGRES_URL` set; see `docs/multi-instance.md`. Human reviewer owns `verified` and category scores.

## Next independent gate and its first acceptance test
I1 (verify protocol support with independent clients). First acceptance test: a stock MCP client (not our own test client) completes initialize, tools/list and tools/call against the gateway, and a stock A2A client completes the agent-card discovery plus message/send flow.


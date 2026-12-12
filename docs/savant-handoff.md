# Savant handoff

## Gate and tested revision
HEAD `acef6e2` (branch `main`, `C:\dev\agentgate`). Ready for review: B0 (`380122b`), T1 (`fa661cd`), T2 (`bbde17d`), X1 (`739b540`). Blocked: A1 (`c5a65e6`) on real Redis/PostgreSQL services; I1 (`642cc28`) on MCP 2026-07-28 / A2A 1.0 support and a real target assistant; D1 (`549e6b0`) on the 5-developer timing study; D2 (`33f452a`) on an independent developer walkthrough; C1 (`acef6e2`) on the WCAG review and the 10-participant study. Open: E1, P1, P2, R1. Next: E1.

## Changed files and user-visible behavior
- T1: `access.requireExplicitPolicy` (opt-in), per-caller `tools/list`, public-only discovery, shared `decideToolCall`/`visibleTools`, scoped OpenAPI imports, `docs/migration.md`, examples. Behavior change: discovery no longer lists tools the caller could not call.
- T2: approvals enforce an authenticated human approver (`approvals.authenticateApprover`), a signed form token, single-use atomic decisions (`StateStore.compareAndSet`), revision binding (changed terms supersede), tenant authority, plain-language terms, audit events with ids only. Without `authenticateApprover` the approval page stays open (development only).
- A1: `rateLimit.store` shares quota counters across instances; `createStateTaskStore` persists A2A tasks; `ApprovalGate.revoke`; MCP fails closed when the approval store is unavailable; atomic `compareAndSet` for sqlite/postgres/redis (Lua, only when the client exposes `eval`); `docs/multi-instance.md`.
- D1: the CLI hint names the published package, the starter ships a working read-only tool, `agentgate check` reports configuration without secrets, `agentgate serve` runs the config over HTTP, and the Next consumer fixture builds and serves the gateway.
- I1: the A2A card declares `protocolVersion: 0.3.0` (the legacy line the official SDK supports); a 1.x `A2A-Version` request is rejected with JSON-RPC -32004; `test/independent-clients.test.ts` drives the official MCP and A2A SDKs; `docs/compatibility.md` records the version matrix. Dev-only deps: `@modelcontextprotocol/sdk@1.32.2`, `@a2a-js/sdk@1.3.0`.
- X1: `test/extensions.test.ts` exercises only the public surface (13 tests); `examples/extension/` is a consumer project with its own tsconfig, a plugin, a file-backed StateStore and a cross-restart shared-quota 429; the SQL/Redis `compareAndSet` adapters were fixed there (undefined binds as SQL NULL / `'null'`); `docs/extending.md`.
- D2: README rewritten; `docs/config-reference.md`, `permissions.md`, `approver-integration.md`, `openapi.md`, `deployment.md`, `troubleshooting.md`, `data-boundaries.md`; historical design notes relabelled; `test/docs.test.ts` keeps README/docs links resolving and the documented rate-limit defaults equal to the middleware (`max 120`, `windowMs 60_000`); the `GatewayOptions.cors` comment now matches the real default (no cross-origin grant).
- C1: `examples/merchant-console/` - an accessible merchant console over a real gateway: synthetic accounts/catalog/calendar, connection tokens with separate `catalog:read` / `calendar:read` / `quotes:read` scopes, consent page (who asks, what is shared, consequences, revoke anytime), preview/approve-once/decline of a draft quote, receipt, revoke (kills pending approvals too), history deletion with the retention explained. No API keys, code or terminal in the participant journey.

## Commands and actual results, including skipped checks
`npm test` at `acef6e2` → 323 tests, 321 pass, 0 fail, 2 skipped (3261 ms). The 2 skipped are the real-service tests in `test/multi-instance-services.test.ts` (`AGENTGATE_TEST_REDIS_URL` / `AGENTGATE_TEST_POSTGRES_URL` not set). `npx tsc --noEmit` → clean; `npx tsc -p examples/merchant-console/tsconfig.json --noEmit` → clean. `test/merchant-console.test.ts` → 7/7. Baseline was 233/233. The WebMCP check ran in a real browser against the demo gateway (tools registered and executed through `/mcp`); no repository test covers it.

## Evidence references and remaining risks
Scorecard: B0 (baseline report), T1 (5 suites), T2 (`test/approval-hardening.test.ts` 10 tests), A1 (`test/multi-instance.test.ts` 9 tests + services suite + docs), I1 (`test/independent-clients.test.ts` 4 tests + `docs/compatibility.md`), D1 (`test/cli.test.ts` 7 tests + `examples/next`), X1 (`test/extensions.test.ts` 13 tests + `examples/extension`), D2 (`test/docs.test.ts` 6 tests + the docs set), C1 (`test/merchant-console.test.ts` 7 tests + `examples/merchant-console`). Remaining risks: real-service proof for A1, sticky-session limits (MCP sessions, SSE streams, OAuth grants), WCAG conformance judged only by automated structure so far, and reviewer judgement for scores and `verified`.

## Migration or rollback instructions
T1: `docs/migration.md`. T2/A1: `docs/multi-instance.md` (migration and rollback are configuration-only; approval records expire by TTL). Shared-state rollback = remove `state`, `rateLimit.store`, the task store and restart.

## Blocked items, named owner or required role, and exact next action
- D1 timing study: give 5 representative developers only the README and record time-to-first-tool-call on their own stacks; pass is every one under 20 minutes.
- A1 real-service proof: needs a machine with Redis and PostgreSQL (or docker). Run `npm run test:services` with `AGENTGATE_TEST_REDIS_URL` and `AGENTGATE_TEST_POSTGRES_URL` set; see `docs/multi-instance.md`.
- I1: needs MCP 2026-07-28 and A2A 1.0 implemented (see `docs/protocol-upgrades.md`) and a real target assistant to drive the gateway.
- D2: an independent developer must follow the protected setup from the packed package on a non-maintainer machine and have the walkthrough recorded; executable snippets are not yet compiled in CI.
- C1: WCAG review by people (keyboard-only, screen reader, mobile widths, 200%/400% zoom, forced colors) and the 10-participant study (3 merchants, 3 assistants).
- Human reviewer owns `verified` and category scores.

## Next independent gate and its first acceptance test
E1 (demonstrate enterprise operations). First acceptance test: document which operations controls exist (SSO/OIDC, SCIM, RBAC/ABAC, audit export, residency, data processing terms) with real evidence for each claim, or mark each one blocked with the exact validation procedure - never a claim without a test or a citation.

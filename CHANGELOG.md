# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-12

First stable release of `@bdbrown4/agentgate`, the policy gateway for MCP and A2A
tool calls.

### Added

- Tool-call policy decisions shared by every surface (`decideToolCall`,
  `visibleTools`): per-caller `tools/list`, public-only discovery, and an
  opt-in `access.requireExplicitPolicy` mode (T1).
- Human approvals that enforce an authenticated approver, a signed form token,
  single-use atomic decisions, and revision binding when the terms change (T2).
- Shared state across instances: a pluggable `StateStore` (memory, SQLite,
  PostgreSQL, Redis) with atomic `compareAndSet`, shared rate-limit counters,
  a persistent A2A task store, approval revocation, and fail-closed behavior
  when the approval store is unavailable (A1).
- A CLI that names the published package, a starter with a working read-only
  tool, `agentgate check` (configuration report without secrets) and
  `agentgate serve` (the config over HTTP) (D1).
- Official-SDK compatibility for MCP and the A2A 0.3.0 line, with a recorded
  version matrix and explicit rejection of unsupported protocol versions (I1).
- A documented extension surface: a consumer example project with its own
  tsconfig, a plugin, a file-backed StateStore, and a cross-restart shared-quota
  test (X1).
- Documentation set: rewritten README plus `docs/config-reference.md`,
  `permissions.md`, `approver-integration.md`, `openapi.md`, `deployment.md`,
  `troubleshooting.md`, `data-boundaries.md`, `multi-instance.md`,
  `migration.md`, `compatibility.md`, and `extending.md` (T1, D2).
- An accessible merchant-console reference: consent page, preview,
  approve-once/decline, receipt, revocation, and history deletion over a real
  gateway with scoped connection tokens (C1).
- A production reference deployment assembled from dependency-free parts:
  OIDC verification, Prometheus metrics, a durable audit sink with replay, an
  upstream catalog service, and a sustained-load harness with explicit pass
  criteria (E1).
- Pull-request CI (typecheck, full test suite, build, and package inspection)
  alongside tag-only publishing (R1).

### Changed

- Discovery no longer lists tools a caller could not call.
- The documented rate-limit defaults match the middleware (`max 120` per
  `windowMs 60_000`).

### Fixed

- The audit sink recovers from a crash between queue truncation and checkpoint
  reset during compaction instead of dropping newly queued records.
- The sustained-load harness samples memory after the measured phase instead
  of reporting startup memory as end-of-run memory.
- A timing-sensitive TTL test no longer flakes under parallel test execution.

### Security

- Approver identity is authenticated, decisions are single-use and atomic, and
  approvals are bound to the revision they were decided on.
- Secrets stay out of configuration reports (`agentgate check`).

### Notes

- The core has zero runtime dependencies. Protocol SDKs are development-only.
- Node.js >= 20 is required.

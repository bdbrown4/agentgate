# B0 baseline report

- **Checkout**: `C:/dev/agentgate`, package `@bdbrown4/agentgate` 1.0.0
- **Commit**: `380122b50f51545bf4b455b0524d17d4c8d224e5` (tag `v1.0.0`, branch `main`, matches `baseline_revision`)
- **Working tree at start**: clean (only the assessment docs copied in afterwards)
- **OS**: Windows 11 (git-bash shell)
- **Node**: v22.23.4 · **npm**: 10.9.9

## Commands and actual results

| Command | Result |
|---|---|
| `npm ci --ignore-scripts` | ok, 4 packages, 0 vulnerabilities |
| `npm run typecheck` | clean (`tsc --noEmit`) |
| `npm test` | **233 pass**, 0 fail, 0 skipped (3 suites, ~2.8 s) |
| `npm run build` | ok (`tsc -p tsconfig.build.json`) |
| `npm pack --dry-run --ignore-scripts` | ok, 54 files, 211.5 kB unpacked |
| clean clone at `380122b` + `npm ci` + typecheck/test/build | all pass (`CLEAN-CHECKOUT-OK`) |

No pre-existing failures. Matches the earlier local review (233 passing, clean typecheck on Node 22.23.4).

## Inventory (claim → source → test → docs)

### Routes (prefix = `basePath`, default `''`)
| Route | Methods | Source | Docs |
|---|---|---|---|
| `/health` | GET | `src/gateway.ts:293` | README |
| `/mcp` | POST, GET, DELETE | `src/surfaces/mcp.ts:434/513/562` | README, `docs/protocol-upgrades.md` |
| `/a2a`, `/.well-known/agent-card.json`, `/.well-known/agent.json` (legacy) | POST / GET | `src/surfaces/a2a.ts:246-249` | README |
| `/.well-known/ai-catalog.json`, `/.well-known/mcp-server-card.json` | GET | `src/surfaces/ai-catalog.ts:108/113` | README |
| `/llms.txt` | GET | `src/surfaces/llms-txt.ts:34` | README |
| `/webmcp.js` | GET | `src/surfaces/webmcp.ts:50` | README |
| `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` | GET | `src/oauth.ts:437-447,467-471` | README |
| `/oauth/register`, `/oauth/authorize`, `/oauth/token` | POST / GET / POST | `src/oauth.ts:449-451` | README |
| `/approvals/*` (path configurable, default `/approvals`) | GET, POST | `src/approval.ts:203/207`, default in `src/gateway.ts:104` | README |

### Defaults
- CORS: **no cross-origin grant** by default (`cors.origins` defaults to `[]`, `src/gateway.ts:258`).
- Anonymous principals: **no scopes**.
- Rate limiter: **process-local map** (`RateLimiter` in `src/middleware.ts`) - documented limitation for A1.
- Approval page path: `/approvals`.

### Protocol versions
- MCP: `2025-06-18` (default), also `2025-03-26`, `2024-11-05`; host-extensible via `mcp.protocolVersions` (`src/surfaces/mcp.ts:127-131`).
- A2A: `0.2.5` (`src/surfaces/a2a.ts:112`).

### Auth / stores / adapters
- Auth: API keys, built-in OAuth server (demo-grade), JWT/JWKS, introspection (`src/auth/`, `src/oauth.ts`).
- Stores: `MemoryStore` (`src/state.ts`), SQLite/Redis/Postgres adapters (`src/state/`).
- Adapters: Express, Node, Next (`src/adapters/`).
- Exports: full barrel in `src/index.ts`.

## Note on scoped guidance
`examples/next/AGENTS.md` applies to the Next example only; it says to read the installed Next.js docs under `node_modules/next/dist/docs/` before writing Next code in that example.

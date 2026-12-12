# Savant handoff

## Gate and tested revision
T1 complete (ready for review) at `fa661cd12b90a546fa70876d9620da04f900a342` (baseline `380122b`). Next: T2.

## Changed files and user-visible behavior
- `src/gateway.ts`: `ConfigurationError`; `decideToolCall` / `visibleTools` (the one scope decision); startup validation of tools and identity sources; registry validator.
- `src/types.ts`: `access.requireExplicitPolicy`, `ToolCallDecision`, `Principal.tenant`.
- `src/registry.ts`: optional validator callback.
- `src/surfaces/mcp.ts`: `tools/list` is per-caller; `tools/call` uses the shared decision; `McpTool.public`.
- `src/surfaces/webmcp.ts`, `src/surfaces/ai-catalog.ts`: public discovery shows only public tools.
- `src/importers/openapi.ts`: per-operation `scopes`.
- `src/index.ts`: exports `ConfigurationError`.
- Examples: `examples/public-catalog/`, `examples/protected-production/`.
- Docs: `docs/migration.md`, plus the assessment docs.
- User-visible: `tools/list` no longer lists tools the caller could not call; `webmcp.js` and the MCP server card no longer publish private tools; misconfigured gateways fail at startup (see `docs/migration.md`).

## Commands and actual results, including skipped checks
`npm test` → 267 pass, 0 fail (233 at baseline); `npx tsc --noEmit` → clean; `npm run build` → ok. Nothing skipped.

## Evidence references and remaining risks
Scorecard T1 evidence: `test/config-policy.test.ts`, `test/access-discovery.test.ts`, `test/access-matrix.test.ts`, `test/examples.test.ts`, `test/openapi.test.ts`. Risks: rate limiting is process-local (A1); whether access is "impossible" is a reviewer judgement; the matrix covers package routes, not host custom routes.

## Migration or rollback instructions
`docs/migration.md`. Rollback: the T1 commits are self-contained (`git revert` them); `access.requireExplicitPolicy` defaults off, so the only unavoidable behavior change is discovery filtering.

## Blocked items, named owner or required role, and exact next action
None engineer-blocked. Human reviewer owns `verified` and category scores.

## Next independent gate and its first acceptance test
T2 - first acceptance test: an approval link opened without an authenticated human session shows no private details and accepts no decision (agent credential alone is not a human).


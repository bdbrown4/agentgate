# Governance

AgentGate is maintained by Ben Brown ([@bdbrown4](https://github.com/bdbrown4)).

## Decisions

- Small changes (fixes, docs, tests): a pull request plus one maintainer
  review.
- Public surface changes (new option, new protocol version, breaking change):
  an issue describing the problem and the alternatives first, then a PR.
  Decisions are made by lazy consensus among maintainers; if consensus fails,
  the maintainer listed above decides and records the reasoning in the issue.
- Everything is documented in the repo, not in private channels.

## Becoming a maintainer

Sustained, high-quality contributions (code, reviews, protocol work) earn an
invitation. Maintainers can review and merge; release rights stay with the
owner until explicitly shared.

## Releases

- Semver: `MAJOR` for breaking changes, `MINOR` for new surfaces and protocol
  versions, `PATCH` for fixes.
- Backwards compatibility: the gateway keeps serving the previous protocol
  lines (MCP `2025-06-18`, `2025-03-26`, `2024-11-05`; A2A `0.3`) even when a
  newer one is the default.
- Published from a tagged commit with a green `npm test && npm run
  typecheck && npm run build`, a CHANGELOG entry, and the packed artifact
  inspected (`npm pack --workspace sdks/typescript --dry-run`).
- Deprecations are announced one minor release ahead and removed at the next
  major.

## Code of conduct

Participation is covered by `CODE_OF_CONDUCT.md`. Security reports follow
`SECURITY.md`.

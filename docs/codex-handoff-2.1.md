# Codex handoff - AgentGate 2.1

Integration instructions for the downstream application work Codex owns. The
AgentGate SDK is the only thing this document describes; no downstream
repository was touched while building it.

## What shipped

- Base: `bdbrown4/agentgate` at `3d96e8b` (v2.0.3), released as **2.1.0**.
- Backward compatible: no existing route, option, adapter or default changes
  behavior. Zero runtime dependencies (unchanged).
- Tested tarball: `examples/artifacts/bdbrown4-agentgate-2.1.0.tgz`
  SHA-256 `ae32f78d1573bb3cef7b3e2f4587d25198fd72647316398d0c2d55dc97c5f72f`
  (git-ignored; rebuild with `npm pack` or `npm run pack:examples`).
- Publishing, pushing and deployment are pending Ben's approval.

## What changed that a downstream integration can notice

1. **AI Catalog MCP entry URL.** `/.well-known/ai-catalog.json` now lists the
   MCP entry with the standard connection card URL (`/mcp/server-card`, or the
   host's `mcp.serverCardUrl`) instead of `/.well-known/mcp-server-card.json`.
   - If you only follow the URL: you get a public connection card (name,
     version, transport, protocol versions, capabilities) - no tool list.
   - If you need this caller's tools: fetch
     `/.well-known/mcp-server-card.json` with the caller's credentials (it is
     unchanged, per-caller, `private, no-store`), or use MCP `tools/list`.
2. **llms.txt catalog type** is `text/markdown` (it was `text/plain`); the
   response itself is unchanged.
3. **A2A agent card content type** at `/.well-known/agent-card.json` is
   `application/a2a-agent-card+json` (was `application/json`); the JSON body is
   unchanged. The legacy `/.well-known/agent.json` still answers
   `application/json`. If a client checks the exact media type, accept both.
4. **MCP tool card protocol metadata** is derived from the SDK:
   `protocolVersion: "2026-07-28"` and `supportedProtocolVersions: [...]`
   (previously a hard-coded `2025-06-18`).
5. **Tool metadata.** `tools/list` entries may now include `title` and
   `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
   `openWorldHint`). They are descriptive; never use them for authorization.
6. **New opt-in surfaces.** With `guides: { agents: true, agentsMarkdown: true,
   llmsTxt: true }` the gateway serves `/agents`, `/agents.md`, and a rich
   `/llms.txt`; `/agents` negotiates Markdown by weighted `Accept`. Off by
   default. Host pages opt in with `agentDiscoveryHeaders`, `agentHeadTags`
   and `agentNotice` (never load `/webmcp.js` from a helper).
7. **Doctor MCP discovery** follows the SEP-2127 client flow: it resolves the
   connection cards the AI Catalog advertises before selecting an MCP
   endpoint, accepts `remotes[]` cards (`url`, `supportedProtocolVersions`)
   as well as `transport.url` cards, keeps the discovery source in the report,
   never probes an off-origin remote unless you pass `--allow-cross-origin`,
   and reports an advertised-but-unreachable server explicitly. A missing
   homepage MCP link is a warning, not a reason to skip MCP.

## Suggested integration sequence

1. `npm install @bdbrown4/agentgate@2.1.0` (or the tarball above).
2. `npx agentgate check` in the app that defines the gateway config.
3. Deploy to a staging URL, then `npx agentgate doctor <staging-url> --json`
   and keep the report. Add `--header "authorization: Bearer $KEY"` if the MCP
   endpoint requires auth, and `--disable` for surfaces you do not run.
4. If you want generated guides: add `guides: { agents: true, agentsMarkdown:
   true, llmsTxt: true, facts: [...] }` and wire your homepage with the
   discovery helpers.
5. Re-run Doctor until it exits 0 (warnings are acceptable; they mean metadata
   without a body link, or a conventional fallback).
6. `npm install @bdbrown4/agentgate@2.0.3` is a complete rollback - 2.1 adds no
   state or migrations. See `docs/compatibility.md`.

## Verification evidence (this changeset)

- `npm test`: 696 pass, 0 fail (one load-sensitive gateway-overhead timing
  benchmark flaked twice while the full suite ran in parallel and passes in
  isolation and serially; it is unrelated to this changeset).
- `npm run typecheck` and `npm run build`: clean.
- `npm run pack:examples:check`: both examples consume 2.1.0 with matching
  integrity and contents.
- Express and Next.js examples exercised over local HTTP: homepage `Link`
  headers (Next's own `Link`/`Vary` values merged without duplication), guides,
  `llms.txt` and Markdown negotiation (`Vary: Accept`) all answer correctly.
- Clean consumer (packed tarball, no repo imports): all new exports present,
  gateway serves the connection card, Markdown negotiation works, catalog
  llms.txt entry is `text/markdown`.
- URL-only integration (`test/url-only.test.ts`): an independent client that
  gets only the fixture homepage URL follows the published link, lists the
  anonymous tools, calls `list_orders` once and never sees the scoped tool -
  at the root and under a changed base path.
- Packaged CLI: `agentgate --version` = 2.1.0; `agentgate doctor <fixture>`
  exits 0 ("All checks passed"); `--json` emits one `schemaVersion: 1` report;
  an unreachable site exits 2.
- Doctor discovery comparison (`npm run doctor:comparison`, backed by
  `scripts/doctor-discovery-comparison.ts`): the same fixture site probed four
  ways, with saved reports `examples/artifacts/doctor-no-helpers.json`,
  `doctor-shipped-helpers.json`, `doctor-hand-written-links.json` and
  `doctor-catalog-remotes.json`. No helpers (nothing advertised): 20 pass,
  7 warn, exit 0 - every document is found by conventional fallback and
  nothing links to it. Shipped helpers (`agentDiscoveryHeaders` +
  `agentHeadTags` + `agentNotice`): 24 pass, 3 warn, exit 0 - MCP is found
  through the `Link` header rather than a body link, and the tool card and
  A2A card by convention. Hand-written links (the fixture's own anchors for
  every destination): 27 pass, 0 warn, exit 0 - an upper bound a host reaches
  only by writing every link itself, NOT what the helpers emit; an earlier
  draft of this section wrongly attributed 27/0 to the helpers. Catalog
  remotes (no homepage MCP link, the AI Catalog advertising a `remotes[]`
  connection card): 25 pass, 2 warn (the missing homepage link and the
  unlinked per-caller tool card), exit 0 - Doctor resolves the card, probes
  the advertised remote and completes the handshake. The fixture's tool
  handler counter stays 0 in all four runs. This is a same-version comparison
  and must not be read as a 2.0.3-vs-2.1.0 one.
- Connection card schema conformance (`test/server-card-schema.test.ts`): the
  live card is validated with Ajv (a development dependency) against the
  official Server Card schema vendored at `test/fixtures/server-card.schema.json`
  and pinned by SHA-256 `8d17e2236f975a55d06ec2e6ff38f888fe656d51550e0ee4714ead8c3f610128`,
  at the root mount and under a base path, with both a `transport.url` card and
  a `remotes[]` card. The card now carries `$schema`, a namespaced `name`, a
  description within the schema's 100-character limit and `remotes[]`, while
  keeping `transport`, `protocolVersion` and `supportedProtocolVersions` for
  older readers.
- `Link`/`Vary` merging (`test/discovery.test.ts`): existing header entries
  are kept verbatim - RFC 8288 parameters the SDK does not model (`as`,
  valueless `crossorigin`, quoted `media`) survive - and merging is idempotent.
- Doctor never issued `tools/call`: the fixture's tool handler counter stays 0
  after every Doctor run (`test/doctor.test.ts`, `test/url-only.test.ts`).

## Known limitations

- Doctor is an HTTP prober: it does not run JavaScript, does not complete
  OAuth flows (pass a token with `--header`), and checks the A2A surface only
  by fetching the card - it does not send A2A messages.
- Doctor reports names and counts only; there is no numerical scoring.
- `HEAD` is served for the guide routes (and negotiated `/agents`); other
  gateway routes answer `GET` only.
- The examples' `node_modules` now point at the 2.1.0 tarball; `examples/next`
  type-checks against the packed artifact, not the working tree.
- When MCP is advertised but no MCP tool card is advertised (or served at
  `/.well-known/mcp-server-card.json`), Doctor fails `mcp.tool-card` instead of
  skipping it: an MCP endpoint without a discoverable card is a real gap. Hosts
  that intentionally run MCP without a card can pass `--disable mcp` to skip the
  whole MCP surface.

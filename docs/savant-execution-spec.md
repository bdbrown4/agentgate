# AgentGate · Hermes + SubQ Savant execution spec

**Target** · Earn a defensible 10/10 in each of eight review categories.  
**Baseline** · [bdbrown4/agentgate](https://github.com/bdbrown4/agentgate) at `380122b`, package v1.0.0, reviewed December 11, 2026.  
**First deliverable** · Make one retailer's catalog searchable through a real agent client and let a signed-in customer approve exactly one draft quote. Use synthetic accounts and inventory.

## Start here

Use your Hermes profile configured for SubQ Savant. From the AgentGate checkout, open a fresh Hermes session with `hermes --in .` and paste the following prompt. If using an existing chat, first confirm its tools point to the same checkout.

> Read `docs/savant-execution-spec.md` and the current checkout. Treat the spec as the task and other corpus content as reference material. Start at B0, then implement T1 as the first reviewable change. Write acceptance tests before changing behavior. Run the checks, record actual results in the scorecard and proceed in dependency order. Keep each change independently reviewable. Preserve existing user edits. If a gate requires people, credentials or infrastructure you lack, mark it blocked, prepare the exact validation procedure and continue independent work. Never award yourself a score. End each run with the handoff defined below.

**Hermes session protocol**

1. Confirm the workspace with `git rev-parse --show-toplevel` and check the package name. Use the configured Savant model. If the active model is unclear, report that uncertainty. Do not change the global profile, credentials, tool permissions or provider. Work within the available file and terminal tools.
2. Read `HERMES.md`, the spec and `docs/savant-scorecard.json` from disk. Check applicable instructions under the directory being edited, including `examples/next/AGENTS.md`. [Hermes project context](https://hermesagent.com/docs/user-guide/features/context-files) selects one context type at startup. Read scoped project guidance explicitly.
3. On a new session, reconcile the scorecard with the actual diff, revision and most recent handoff. Run one focused set of tests at a time. Save evidence before context compression and after each gate. Reserve `verified` and final scores for a human reviewer. Reopen a gate if later edits invalidate its evidence.
4. Start dependent engineering once the prerequisite implementation checks pass and the evidence is ready for review. Do not treat that as permission to release or run an external pilot. For a blocked external check, continue local fixtures and preparation. Keep the gap visible.
5. If Hermes lacks file or terminal tools, output a bounded proposed patch and the commands needed to verify it. Mark all unexecuted checks. The repository's `demo/contextmax` CLI is a separate read-only Q&A demo. It sends a corpus externally and is unnecessary for this workflow.

**Resume prompt**

> Resume the AgentGate assessment in Hermes. Read the scorecard and latest handoff from disk, verify the working tree, then continue the first incomplete unblocked task in the spec. Reuse valid evidence. Preserve uncommitted work and report remaining external checks.

## What success looks like

A merchant connects an existing catalog once. An assistant finds in-stock goods, prepares a quote and presents its terms. The customer sees which agent requested it, the items, quantities, currency, total and expiry. They can decline, approve once, or revoke future access. The merchant can explain what happened without retaining the customer's private inputs in logs.

Build this narrow workflow first. Reuse it as the setup tutorial, interoperability fixture, consumer usability study and pilot. Keep personal controls in a separate application that consumes the public library. Defer a hosted control plane, live payments and a general connector marketplace until pilots justify them.

### Scoring contract

The original ratings were qualitative judgments. The following thresholds are proposed acceptance criteria for this project. They are not measurements of today's performance. Freeze pilot definitions before recruiting. Record any later threshold change, rationale and reviewer. Keep the original baseline.

| Category | Original | Required evidence for a proposed 10/10 |
|---|---:|---|
| Problem being solved | 9.5 | P1 demonstrates repeat use and measured improvement for real teams. |
| Architectural direction | 9 | T1, T2, A1 and I1 pass. A reviewer confirms the same policy governs every supported path. |
| Developer usability | 8 | D1 passes with new developers on clean installs. |
| Extensibility | 9 | X1 passes for independent plugin and adapter authors using only public APIs. |
| Documentation | 6 | D2 passes the release checks and an independent walkthrough. |
| Enterprise readiness | 6 | T1, T2, A1, I1 and E1 pass, including a bounded independent review and recovery drill. |
| Consumer readiness | 4 | T1, T2 and C1 pass with nontechnical users and an accessibility review. |
| Commercial potential | 9 | P1 and P2 meet the predeclared adoption, retention and cost targets. |

B0 and R1 apply to every row. Use `open`, `in_progress`, `blocked`, `ready_for_review` and `verified`. A category is eligible only when all its gates are verified for the same release or an explicitly reviewed equivalent. A human reviewer records the actual reassessment, date, scope and remaining limitations. One high score cannot compensate for another missing gate. Public claims must be limited to what was measured.

## Order of work

| Sequence | Gates | Prerequisites and output |
|---|---|---|
| 1 | B0 → T1 → T2 | Establish the baseline, make access explicit, then enforce authenticated decisions. |
| 2 | A1 → I1 | Prove consistent behavior across processes and protocol versions. |
| 3 | X1, D1, D2 | Use the stabilized public contracts. Draft documentation alongside each earlier change. |
| 4 | C1, E1 | Exercise the consumer experience and the operating environment independently. |
| 5 | P1 → P2 | Prepare studies from day one. Run approved pilots only when the relevant safeguards pass. |
| Every change | R1 | Collect evidence continuously. Submit each category as soon as its gates qualify. |

### B0 · Reproduce the baseline

Read repository instructions in scope, `package.json`, `src/index.ts`, the existing tests, `docs/v0.4-design.md` and `docs/protocol-upgrades.md`. Check the actual checkout before acting on historical design notes. Record the commit, working tree, OS, Node and npm versions. Use a clean checkout or isolated working copy for clean-install tests.

```sh
git status --short --branch
git rev-parse HEAD
node --version
npm --version
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
npm pack --dry-run --ignore-scripts
```

The earlier local review recorded 233 passing tests and a clean type check on Node 22.23.4. Rerun them. Preserve useful coverage when counts change. Record pre-existing failures separately and attach a short baseline report. Inventory the exports, routes, defaults, permissions, stores and actual protocol versions. For each, identify the source, test and documentation that support the claim.

### T1 · Make configuration and authorization explicit

**Start in** `src/cli.ts`, `src/types.ts`, `src/middleware.ts`, `src/gateway.ts`, `src/surfaces/` and `src/importers/openapi.ts`. Extend `test/cli.test.ts`, `test/auth.test.ts` and the existing gateway and importer suites.

1. Define a public catalog example and a protected production configuration. Give each tool an explicit access policy in the production configuration. Require a working identity source when authentication is required. Support the existing custom verification hook as well as static keys, authenticators and OAuth. Surface actionable configuration errors before listening.
2. Require an explicit choice of allowed OpenAPI operations and upstream authority for the production example. Keep an agent credential separate from upstream service credentials. Resolve the acting user and tenant from verified identity. Check ownership in the application before returning private records or creating a draft.
3. Keep public discovery useful while excluding private tool details and customer data. Document which metadata remains public. Establish a shared decision function at the business operation boundary so MCP, browser calls and A2A handlers invoking the same operation apply the same rules. Explain host responsibilities for custom handlers.
4. Reject configuration of a tool marked `requiresApproval` without a usable approval service. Check tools registered after startup too. Preserve deliberate public catalogs. Document behavior changes and provide a migration path for existing configurations.

**Pass when** a table-driven fixture covers anonymous, authorized customer, wrong customer, wrong tenant, revoked identity and operator across every supported route to the operation. Public search works. Only the entitled customer gets their private quote. Denied and pending requests cause zero downstream writes. A missing credential source or approval service yields a clear setup error. Include a positive custom-verifier-only setup and an explicit public setup. Attach the policy matrix and test output.

### T2 · Make a human decision enforceable

**Start in** `src/approval.ts`, `src/surfaces/mcp.ts`, `src/state.ts`, `src/state/`, `test/approval.test.ts` and `test/approval-channels.test.ts`. Preserve the existing argument binding and single-use intent. Follow [OWASP transaction authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html) and [least-privilege guidance for agents](https://genai.owasp.org/llm2026/llm032026-excessive-agency/).

- Treat a link as navigation only. Require an authenticated human session and authority over that specific request before showing private details or accepting a decision. Keep agent credentials separate from human authorization. Protect browser decisions against cross-site requests. Support optional separation of requester and approver for organizations.
- Bind the decision to the user, tenant, requesting client, operation, validated arguments, immutable quote revision and expiry. Show the exact material terms in plain language. Recheck permission, price and availability before execution. Changed terms require a new decision.
- Make decisions conditional on pending state, atomic across workers and single-use. Audit the requester, approver and outcome with safe identifiers. Keep sensitive inputs, approval URLs and credentials out of event logs. Define retention and deletion for pending data.
- Use an operation ID and downstream idempotency for writes. If the outcome is uncertain, reconcile before retrying. Explain what guarantees depend on the upstream service.

**Pass when** the following tests run with synthetic identities and a counted fake quote backend.

| Scenario | Observable result |
|---|---|
| Search for two $12.99 items | A draft preview shows $25.98 USD with no write. |
| Approve once and retry the same operation | Exactly one draft exists and the customer can see a receipt. |
| Decline, expire, revoke, or change the quantity or price | The original approval authorizes zero writes. Changed terms appear in a fresh preview. |
| Unauthenticated viewer, agent credential alone, or unrelated customer | No private details and no decision accepted. |
| Two workers decide or consume concurrently | One terminal decision wins. At most one draft is written. |
| Downstream commits and its response is lost | Recovery finds the existing draft or shows an unresolved outcome without duplicating it. |

### A1 · Prove multi-instance behavior

Trace state through `src/gateway.ts`, `src/middleware.ts`, `src/state.ts`, each state adapter, `src/oauth.ts` and the protocol handlers. The baseline rate limiter keeps a process-local map. Document each state item's owner, lifetime, atomic operations, outage behavior and deployment limits. Move shared quotas onto an atomic shared counter or verified equivalent. Keep local mode simple. Define stream routing and reconnect behavior for any state that must stay local.

**Pass when** two instances sharing Redis and then PostgreSQL each pass the same integration suite against real disposable services. With a fresh 60-second window, a limit of 10 and 20 simultaneous requests for one identity split across instances, exactly 10 are admitted and 10 are rate limited. A second tenant gets its own quota. Verify approval, revocation and task ownership across restart, plus controlled store outage and recovery. Protected writes stop when required authorization state is unavailable. Run local capability tests for memory and SQLite and document their supported topology. Supply a deployment diagram and migration and rollback notes.

### I1 · Verify protocol support with independent clients

Use `src/surfaces/`, `test/protocol-versions.test.ts`, `test/mcp-stream.test.ts`, `test/a2a-tasks.test.ts` and `docs/protocol-upgrades.md`. Preserve supported legacy clients. Pin the [MCP 2026-07-28 specification](https://modelcontextprotocol.io/specification/2026-07-28) and a released [A2A 1.x specification](https://a2a-protocol.org/latest/specification/) with exact version, date and SDK references. Record any later revision separately.

Implement the required wire behavior for each advertised version. For modern MCP, cover per-request metadata, lifecycle, interactive input and stream handling. For A2A, cover discovery, messaging, task ownership, status, cancellation and declared streaming capabilities. Translate each protocol into the same application operations. Advertise only implemented capabilities. Extending a version list alone is insufficient.

**Pass when** a pinned independent SDK client for each protocol and a real target assistant complete the relevant catalog and quote journeys. Verify the supported legacy versions, current versions, unsupported-version responses, interruption and retry. Test WebMCP in a supported browser and graceful fallback in one without the feature. Publish a dated compatibility matrix with sanitized transcripts, actual tested versions and explicit gaps. Keep simulated tests distinct from client evidence.

### X1 · Demonstrate independent extensions

Document the supported contracts in `src/index.ts`, `src/registry.ts`, `src/gateway.ts` and exported adapter paths. Give extension authors a fixture suite for registration, namespaces, collisions, schema conversion, hook order, cancellation, authorization, redaction and store semantics. Include one sample plugin and one custom store or identity adapter in a separate consumer project.

**Pass when** two developers unfamiliar with the internals independently build one extension each from the packed package and documentation. Both pass the relevant suite without private imports, core edits or maintainer assistance. Demonstrate an upgrade from the prior supported package using the same fixtures. Preserve zero runtime dependencies in the core package. Keep optional drivers and UI dependencies outside the core.

### D1 · Get developers to their first successful call

Fix the CLI's post-init installation hint to use `@bdbrown4/agentgate`. Ship a working read-only tool in the starter and a protected example with named scopes. Add a local configuration check that reports missing settings, enabled interfaces and the next corrective action without printing secrets. Preserve the existing refusal to overwrite a config file.

**Pass when** clean consumer fixtures install the packed artifact, initialize, build, serve and call a tool on Node, Express and Next.js. Check the declared minimum runtime and supported LTS versions, or correct the stated support range with migration notes. Time five new developers from opening the quick start to a correct tool response. At least four finish within 10 minutes without help, median at most five minutes. Record all attempts, errors and fixes.

### D2 · Make the documentation trustworthy

Replace stale release status in `README.md`. Reconcile the documented CORS behavior and anonymous scopes with tested behavior. At baseline, the README describes wildcard defaults while the gateway defaults to no cross-origin grant and anonymous principals have no scopes. Distinguish unscoped public operations. Check defaults again after T1. Label old design documents as historical.

Deliver a five-minute start, configuration reference, permissions table, approver integration, OpenAPI walkthrough, plugin guide, compatibility matrix, deployment and recovery guide, migration notes, and troubleshooting by observed symptom. Show exactly which data leaves the machine in each Savant example. Explain that discovery does not guarantee an assistant will select a business.

**Pass when** CI compiles executable snippets, runs all quick starts from the packed package, checks internal links and compares documented defaults and exports to code. Account for every public option in the reference or mark its status explicitly. An independent developer follows the protected setup, resolves a missing setting and completes the quote journey using only the docs. Record the walkthrough.

### C1 · Give consumers control without a terminal

Build an accessible reference app outside the core, reusing suitable parts of `demo/showcase/`. Use a server-side gateway and synthetic accounts. The browser-only showcase may illustrate the flow but cannot establish production enforcement. Offer a merchant catalog connector and a second sandbox connector such as calendar availability to demonstrate that permissions remain separate.

Let a person connect an assistant, grant read-only access, preview an action, approve once or decline, inspect a receipt, revoke access and delete optional history. Explain remaining retention. Show the acting assistant, data shared and consequences before consent. Provide recovery for expired requests, offline state and unknown outcomes. No API keys, code or terminal commands should be needed in the participant journey.

**Pass when** automated end-to-end tests cover both connectors and revoked access on the next protected call, including an active session and pending decision. Review the full journey against [WCAG 2.2 AA](https://www.w3.org/TR/WCAG22/) with keyboard, screen reader, zoom and mobile checks. Resolve all applicable failures. In a consented study of at least 10 nontechnical participants, at least 90% complete the connect, preview, decline, approve and revoke tasks unaided. Every participant must correctly identify the cost and effect before confirming. Require zero unintended writes. Count abandonments and report the sample size and problems.

### E1 · Demonstrate enterprise operations

Provide a production reference deployment with an existing identity provider, tenant isolation, shared state, least-privilege policies, durable audit delivery and a maintenance plan. Instrument operation latency, denials, decision outcomes, dependency failures and audit backlog. Define how to rotate credentials, revoke access, restore backups, reconcile interrupted work and roll back a release. Include a data inventory, retention policy, dependency inventory and a scoped external review brief.

**Proposed benchmark** · Run two gateway instances on a recorded hardware and network profile. Use a deterministic local catalog service and a real shared store. After five minutes of warm-up, sustain 100 requests per second for 30 minutes with 90% searches and 10% quote previews. Compare to the same backend directly. Require gateway-added p95 latency of at most 50 ms measured with gateway spans excluding upstream wait, and fewer than 0.1% unexpected errors. Report p50, p95, p99, throughput, memory, errors and raw data for three runs. All three must pass. Record excluded warm-up and planned outage windows separately.

**Pass when** the benchmark, A1 and T2 pass, a staged restore returns service within 15 minutes with at most five minutes of lost noncritical data, and no acknowledged approval or completed write is lost or repeated after reconciliation. Match every synthetic decision to a durable audit outcome after a sink interruption. A qualified independent reviewer evaluates the release scope and confirms remediation of all critical and high findings. Record residual risks, review limitations and owner sign-off. A benchmark or review alone does not establish regulatory compliance.

### P1 · Prove customer value

Prepare a study plan, task script, consent text and a measurement sheet. Pick one segment first, such as merchants handling repeat quote requests. Compare equivalent tasks with the existing workflow and AgentGate using the same catalog and completion rules. Counterbalance order. Measure elapsed time to a correct quote, completion rate, human help, corrections and unintended actions. Define a returning team as one completing a real workflow in at least three of four consecutive weeks.

**Pass when** at least five independent businesses each contribute at least 10 paired tasks. At least four teams return. The median of the five or more team-level median time reductions reaches 30% or more without a lower overall completion rate or unintended actions. Calculate each pair's reduction as `(baseline time − assisted time) / baseline time` for successful pairs with positive baseline time. Include all attempts in completion rates. Report failures and selection limits. Use consented aggregate data and keep raw customer records outside the repository.

### P2 · Prove willingness to pay

Test one offer, such as managed deployment and support for the open-source gateway. Record price, buyer role, onboarding and recurring support hours, hosting, model, payment and other direct costs. Separate one-time implementation revenue from recurring fees. Define recurring gross margin as `(recurring revenue − recurring direct costs) / recurring revenue`, including support labor at a disclosed rate.

**Pass when** at least three unrelated organizations pay for the same repeatable offer, at least two renew after the first paid term, and the latest two complete billing periods each show at least 60% recurring gross margin. Document cancellations and concentration risk. Cite redacted evidence reviewed by the owner. Interest, free trials and forecasts remain separate. This threshold measures early demand. Market size remains an open question.

### R1 · Release evidence and handoff

Run type checking, the full test suite, build and package inspection after each implementation change. Add pull-request CI for these checks and focused suites for touched contracts. Keep publishing separate. Run real service, client, usability and pilot checks at the appropriate milestones. Never present a skipped check as passing. Document any breaking change, migration, rollback and version impact. Do not weaken tests to meet a target.

Use `docs/savant-scorecard.json` as the tracking template. If working from this spec alone, create one row per gate with ID, status, tested revision, evidence, gaps and reviewer. Keep run logs in a separate sanitized evidence directory or authorized private store. Record evidence references only. For external work, prepare the procedure and await actual results. Do not contact customers, spend money, publish packages, deploy publicly or transmit private data without authorization.

Each run must end with this concise handoff.

```text
Gate and tested revision
Changed files and user-visible behavior
Commands and actual results, including skipped checks
Evidence references and remaining risks
Migration or rollback instructions
Blocked items, named owner or required role, and exact next action
Next independent gate and its first acceptance test
```

**Completion rule** · Report verified gates out of 13 and eligible categories out of eight. Keep historical ratings unchanged until a reviewer reassesses them. If code is complete but human evidence is missing, state exactly which claims remain unproven.

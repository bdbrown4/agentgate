# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.4.1] - 2027-01-02

TypeScript 4.4.1 and AgentGate Connect 1.4.1 tighten recovery after an
interrupted payment. Before updating shared workers, read the
[payment rollout steps](docs/migration.md#typescript-441-and-connect-141).
No change to public package names or gateway entry points is required.

### Fixed

- Retain payment terms through an uncertain dispatch. A cancellation
  during dispatch requires reconciliation. Release an interrupted budget
  hold only when its identity and amount match the original claim.
- Verify recovered amounts against the approved currency, scale, network
  and limit. A partial capture remains observable and cannot complete a
  full ACP order. Prevent stale checkout snapshots from undoing refunds,
  failures or pending reconciliation.
- In Rust, check checkout ownership throughout session edits and
  completion. Prevent a late worker from overwriting a newer edit.
- Keep AP2 consent claims single-use across release and reuse. Wait for
  old temporary release markers to expire before accepting new claims.
- Protect private approval failures on both JSON and event streams,
  release cancelled MCP requests, and validate A2A artifacts before
  binding tasks. Stop journal migration on malformed scoped records.
- Report a Python MCP discovery deadline as a timeout even when the
  event loop delivers the timer callback before the next clock tick.
  Explicit caller cancellation keeps its own outcome.
- Keep TypeScript Doctor within its discovery budget, including when
  the homepage is missing or the conventional MCP path returns HTML.
  Correct generated scoped tool examples and simulation inputs.

- Recheck payment ownership and cancellation after reserving funds and
  before dispatch. On interruption before dispatch, release known holds
  before allowing a retry. In Python and Go, recheck the approval
  policy before consuming a grant. In TypeScript, retain uncertain provider
  outcomes for reconciliation. See [recovery](docs/transactions.md).
- Reject an incomplete ACP payment instrument in Rust even if a legacy
  token is also present. Legacy requests that omit the instrument still work.
- Refuse new ACP checkout completions at the exact expiration instant in
  Go, .NET and Rust, matching Python and TypeScript. Existing receipts and
  unresolved payment attempts keep their recovery paths.
- Check the payment journal before resuming an expired ACP session in
  Go, Rust and .NET. In Rust, preserve the attempt key if a running payment
  was cancelled while the provider could still be acting. In Python,
  defer recovery if the journal cannot be read after checkout expiry.
- Preserve storage failures during budget cleanup in Python, .NET and Rust,
  even when the backend uses the same message as a closed reservation.
- Keep request-specific MCP fields out of cached approval notices in Go
  and Python. Preserve the request ID and structured error details when a
  tool returns malformed metadata. Reject malformed prompt arguments in Go
  and .NET before invoking the handler.
- Finish outstanding .NET progress writes before the final reply. Serialize
  concurrent SQLite shutdown in Python and run gateway cleanup once.
- Recognize a direct GET 405 at the conventional MCP endpoint in
  TypeScript and .NET [Doctor](docs/doctor.md) when the server allows POST
  or omits the Allow header.
- Check the shape of federated A2A task responses in TypeScript before
  recording a task binding.

### Changed

- Separate HTTP framing, tool execution, discovery and payment recovery
  into smaller native components. Public package entry points stay the same.
- Clarify approval retries, payment evidence and CLI side effects. Test
  the documentation against packaged SDKs and run the approval and
  spending examples with isolated data.

## [4.4.0] - 2026-12-29

TypeScript 4.4.0 and AgentGate Connect 1.4.0 add [search quality](docs/search-quality.md)
to Doctor in TypeScript, Python, .NET, Go and Rust. Existing website checks
and the hosted checker continue to make zero business tool calls.

### Added

- Score up to 500 captured queries offline with `doctor --search-quality FILE`
  or the SDK's test API. Use expected IDs, negative controls, optional extra
  matches and a first-relevant-result rank limit. Reports use case numbers
  and counts so queries and returned records stay out of CI logs.
- Run search-only `expect.search` cases against a trusted local MCP server.
  These require a reviewed file and exact tool allowlist, plus a read-only
  hint without a destructive hint. Valid relevance misses let the remaining
  cases run. Invalid results and tool errors stop the batch.
- Check all five CLIs against the same offline and stdio examples, including
  invalid inputs, tool errors and zero-call preflight failures.

## [4.3.1] - 2026-12-27

TypeScript 4.3.1 and AgentGate Connect 1.3.1 for Python, .NET, Go and Rust
preserve WebMCP metadata across browser APIs. Applications can keep their
current loader and tool definitions. If you cache `/webmcp.js` separately,
refresh it when you deploy the gateway.

### Fixed

- All five gateways now supply declared WebMCP output schemas to the
  flat `modelContext` API as well as `window.toolManager`. Explicit
  read-only tools gain the draft `effectHint: 'none'` when the page has
  supplied no effect hint. Registration paths, raw MCP envelopes and
  application policies remain unchanged. See [browser verification](connect/README.md#webmcp-across-browser-generations).

## [4.3.0] - 2026-12-27

TypeScript 4.3.0 and AgentGate Connect 1.3.0 for Python, .NET, Go and Rust add
[transaction and recovery contracts](docs/transactions.md). Adoption is opt-in.
Gateway dispatch, payment integrations and Doctor retain their existing behavior.

### Added

- Authorize each attempt and share an atomic claim for one merchant, purchase
  and business effect across routes. Bind the approved subject and terms.
- Reconcile a lost response using the original provider key and route. A pending
  record stays closed to another dispatch. The host must supply durable state,
  provider idempotency and authoritative evidence.
- Test concurrent submissions, worker restarts, failed and cancelled outcomes,
  changed terms and access denial in an isolated application. Verify actual
  effects separately from the returned receipt.

## [4.2.0] - 2026-12-27

TypeScript 4.2.0 and AgentGate Connect 1.2.0 for Python, .NET, Go and Rust add
[read-only contract tests](docs/contract-testing.md). Existing gateways and
Doctor commands keep their defaults. No application state migration is required.

### Added

- Send one input through MCP, a browser WebMCP callback and A2A 1.0 in order.
  Check each structured result against the same application expectation.
- Compare independent state snapshots around each call, even on a reported
  transport failure. Stop on the first difference with a protocol and stage.
- Run the five installed libraries through the same browser and HTTP fixture.
  The suite covers insufficient stock, hidden writes, payment attempts,
  malformed replies and transport failures. Use disposable fixtures, since
  these tests invoke the application and cannot undo a write.

## [4.1.0] - 2026-12-26

TypeScript 4.1.0 and AgentGate Connect 1.1.0 for Python, .NET, Go and Rust add
[opt-in MCP connection analytics](docs/mcp-analytics.md). Existing HTTP counters
and audit hooks keep their behavior. No state migration is required.

### Added

- Count `initialize`, `server/discover`, `tools/list` and `tools/call` outcomes.
  Distinguish tool errors, pending approvals and cancellations even over HTTP 200 or SSE.
- Send fixed-label increments to an application-owned sink or read up to 24 UTC hours
  of local totals. Optional source hints separate monitor, test and referral activity.
  The SDK sends no telemetry to an external service.
- Compare all five installed implementations with a shared set of expected results,
  including batches, interrupted calls and failing sinks.

## [4.0.0] - 2026-12-25

The TypeScript SDK moves to **4.0.0**. The npm package name and import
paths stay the same. The major version covers
behavior changes for existing applications, especially account identity,
storage, approvals, payment validation and tool lifecycles. The four other
SDKs start at **1.0.0** and have independent release schedules.

### Added

- Python, .NET, Go and Rust can each run a public gateway, application tools and Doctor in their own runtime. Compare the [SDK APIs](docs/language-reference.md) and the [test matrix](docs/compatibility.md). Private services remain an optional deployment mode.
- TypeScript A2A message handlers can check `ctx.streaming` to return either a task snapshot or an event stream. The showcase exercises persisted artifacts and owner-scoped task reads.
- UCP creates independent JSON copies in the gateway's JavaScript realm. This keeps cart fingerprints and checkout approvals consistent in hosts that provide their own cloning functions.
- The [portable starter](docs/native-cli.md) gives all five CLIs the same JSON project. The TypeScript CLI keeps its existing starter by default.
- Each SDK lives under `sdks/<language>`. The private workspace root runs builds and tests. Use `npm pack --workspace sdks/typescript` to create the TypeScript archive.
- TypeScript Doctor accepts `--bearer-env NAME` for authenticated checks. Unknown options are usage errors. Stdio processes receive a minimal environment. Forward a required locale explicitly with `--env LANG`.

### Upgrade notes

- Read the [4.0 migration guide](docs/migration.md#typescript-40-upgrade) before moving traffic. Stop all 3.12.x writers, including background jobs, before starting new workers on a shared journal or payment store. The claim formats cannot safely run together.
- [Upgrade approval workers together](docs/migration.md#upgrading-shared-approval-workers) when sharing persistent state. Each pending approval now has an independent deadline. A withdrawal or expiry can no longer free the slot occupied by a newer request.
- Custom approval stores need atomic `take`, `add` and `compareAndSet`. The gateway enforces `approvals.pendingLimit` at the configured positive integer, default 10.
- Introspection identities include their provider namespace. User tokens require a stable `sub` or `username`. Review [ownership mappings](docs/migration.md#identity-and-access) and the form-encoded HTTP Basic credentials sent to the provider.
- [Payment upgrades](docs/payments.md#upgrade-an-existing-integration) require outstanding MPP challenges to expire, including charges in a network-specific asset. Reconcile uncertain delivery before retrying.
- MPP `auth: true` requires an authenticated principal even on an open gateway. Without an identity source the buyer receives HTTP 401. Set `auth: false` only for deliberately anonymous resources.
- MPP removes `Set-Cookie` and credential headers from delivered responses. Establish browser sessions outside `deliver()`. Verify body, query and payment-header binding across workers.
- ACP merchant pricing must preserve every requested item ID and quantity, including separate duplicate lines. The totals callback receives the validated fulfillment selections. Check the [checkout examples](docs/native-checkout.md) before changing a merchant adapter.
- The general payment price resolver returns the exact total for each quantity. Use `InvalidQuote` for customer-readable pricing errors. [Spending limits](docs/native-payments.md#configure-spending-limits) reject unknown or null cap fields.
- An MCP timeout now returns at the deadline even if application code ignores cancellation. Observe the abort signal and make writes idempotent. An error response does not prove the handler stopped.
- An input validator that throws now returns JSON-RPC `-32603` with the original ID over HTTP 200. Check the RPC result on JSON and event streams.
- `agentgate simulate` exits unsuccessfully when a simulated tool returns an error. Check automation that previously accepted that result.
- Recheck OpenAPI imports for supported parameter serialization and media types. Convert Swagger 2.0 documents before import. Set final upstream URLs directly.

### Fixed

- A2A task reads and cancellations recheck current scopes, tenant and owner across restarts and delegated handoffs. Unavailable private tasks return the missing-task response.
- Shared quota windows account for legacy MCP batch entries. The liveness route skips the rate store. TypeScript SQL stores sweep expired rows in bounded batches and SQLite waits for a concurrent writer during setup.
- OAuth checks a refresh request's resource before rotating its token. Introspection separates the subject, username and client identity namespaces.
- Doctors reject ambiguous or cross-origin MCP session IDs. The documentation build distinguishes unreleased sources from tagged TypeScript packages.
- The native public gateways match the TypeScript Node adapter’s default 1 MiB request limit and JSON response for an oversized body. See [gateway settings](docs/native-configuration.md) for per-host configuration.
- Recovery distinguishes evidence writes before and after a payment is dispatched. An interrupted, undispatched attempt can be retried under the same key. A possible provider commit requires reconciliation. Whole JSON quantities such as `2.0` and `2e0` select the same basket as `2`.
- The Python ASGI gateway observes client disconnects during MCP tool execution. Python and Rust preserve the ability to reconcile an interrupted dispatch.
- Native Doctors check local notification envelopes, reply IDs and blank version entries before falling back to an older protocol. Valid notifications can still precede a reply.
- A2A cards include skill tags in both response formats. Custom MCP names, versions and instructions survive discovery. A long Unicode card description ends at a complete code point.

- The experimental AP2 verifier now checks the requested line items,
  revision, precision and holder proof. Delegation constraints must be
  fully disclosed. Receipt verification checks its issuer and purpose.
  The engine compares the signed basket to the requested payment.
  Reviewers can use the shared [payment checks](connect/ap2-conformance.py)
  with locally generated test keys. No processor account is needed.

- Experimental ACP checks the current scope on retries and binds each
  idempotency key to its principal, action and checkout. Mutations share a
  session lease across workers. Completion reads `payment_data.instrument.credential.token`,
  accepts the legacy `payment_data.token` alias and retains the buyer.
  Sandbox tokens honor the checkout they were issued for.
  Use a store with atomic add and compare-and-set for shared checkouts.

- Payment HTTP and MCP receipts keep ownership metadata private. Quotes
  require a consistent currency, precision and network. Malformed fields
  fail before an operation starts.

- Payments claim the dispatch before reserving funds. Delayed duplicates
  cannot release a winning worker's hold. A reservation checks the owner
  and exact asset. Each currency uses its own accounting window, and
  reconciliation remembers which method an implicit default selected.

- Authentication errors now give callers the two supported credential headers
  without the malformed placeholder in the previous message.

- Browser clients can send the required `Mcp-Method` and `Mcp-Name` headers
  through the gateway's CORS preflight for stateless MCP requests. The configured
  host and origin checks still apply.

- OpenAPI operation parameters now override path defaults after local reference
  resolution. Imported tools preserve special property names, bound reference
  expansion, apply host headers case-insensitively and only send declared bodies.
  Set the final upstream URL directly. Requests omit ambient credentials and
  refuse redirects to keep host-provided headers on their intended endpoint.

- The discovery parser now distinguishes relation parameters from quoted
  titles and handles escaped quotes and commas without losing later links.
  The gateway includes the catalog media type so merging the default
  advertisement with page links preserves agreement between HTML, GET and HEAD.

- Human approval grants stay bound to the tenant that requested them.
  Replacing superseded terms and simultaneously cancelling requests now
  release their pending slots. Workers replace only the index entry
  they read when recording the next approval.

- A delayed operation claim now preserves records created while it waited.
  Conditional updates accept equivalent JSON across SDKs even when object
  fields or Unicode escapes are serialized differently. Array order and
  primitive types still matter.

- The Redis adapter now uses millisecond expiry for fixed counter windows
  with both node-redis and ioredis. A conditional update at the expiry
  boundary can no longer turn an expiring record into a permanent one.

## [3.12.2] - 2026-12-24

### Fixed

- [Doctor](docs/doctor.md) reads through empty event-stream frames and
  notifications to the matching reply. It completes legacy initialization
  with the negotiated protocol version and session before listing tools.
- HTTP and stdio validate discovery, cached listings and nested schemas.
  A successful handshake without a tools capability reports `no-tools`.
  Doctor skips the listing and fails any explicit tool expectations.
- The four [native Doctor previews](docs/native-doctor.md) agree on
  single-use CLI flags, multi-remote cards, version lists, schema sets
  and positional arrays. The [bakery examples](docs/connect.md) enforce
  the same basket fields and quantity bounds across all five languages.
  The native 0.1.0 packages require separate publication.

## [3.12.1] - 2026-12-24

### Fixed

- The OpenAPI importer verifies that each request resolves to its intended
  operation before accessing upstream credentials. Keep the complete set of
  upstream paths in the document, including operations you leave out of the
  tool list. Unsupported parameter encodings now fail explicitly. See the
  [OpenAPI guide](docs/openapi.md) before upgrading an existing import.
- The four [native Doctor previews](docs/native-doctor.md) handle compatible
  legacy negotiation and local server requests during inspection. They check
  each result block, reject ambiguous CLI options, honor Markdown alternates
  from HTTP Link headers and distinguish visible addresses from link targets.
  The native packages are versioned separately from the npm gateway.

### Documentation

- [Choose a language](https://bdbrown4.github.io/agentgate/docs/languages/)
  for an embedded gateway, a private tool service or a standalone Doctor.
  The TypeScript API reference covers the npm package.

## [3.12.0] - 2026-12-24

### Added

- [AgentGate Connect](docs/connect.md) preview. Run `agentgate connect` on Node
  or use the container build. Select existing MCP tools, A2A skills and
  OpenAPI operations in a JSON configuration file. Validate it offline or
  check discovery without calling business operations.
- Independently versioned Python, .NET, Go and Rust SDK previews.
  Each serves typed handlers privately and exports a reviewable tool policy.
  The TypeScript package keeps its existing name and runtime dependency policy.
- [Native Doctor](docs/native-doctor.md) engines in all four languages.
  Inspect websites and stdio servers, or explicitly authorize reviewed local
  cases. The native tools and libraries have separate distribution packages.
- Shared conformance tests for the two-loaf quote, scoped inventory, browser
  registration, HTTP discovery and local MCP inspection.

## [3.11.0] - 2026-12-23

### Added

- [Functional cases for local MCP servers](docs/doctor.md#run-functional-cases-over-stdio).
  Doctor can run reviewed inputs in order and check literal text or exact
  structured results. Calls require both `--cases` and a matching
  `--allow-tools` list with `--stdio`. Default checks, website checks and
  hosted Doctor still make zero tool calls.

### Changed

- Local Doctor reports counts for read-only hints, other hints and MCP
  defaults. Omitting optional hints passes. Conflicting read-only and
  destructive hints warn, and malformed annotation fields fail.

## [3.10.0] - 2026-12-23

### Added

- [Doctor for local MCP servers](docs/doctor.md#check-a-local-stdio-server).
  Run `agentgate doctor --stdio -- node ./server.mjs` with a trusted
  command. Check negotiation, paginated listings, schema structure,
  annotations and expected tool names without invoking a tool.
- The CLI supports modern discovery and legacy initialization, explicit
  environment forwarding, bounded messages, and text or JSON reports.
  Local processes run with your permissions. The hosted checker and
  `probeSite` continue to accept web URLs only.

## [3.9.1] - 2026-12-21

### Security

- The experimental [UCP adapter](docs/ucp.md) checks schema authority,
  rejects conflicting platform and idempotency metadata, and bounds
  JSON body reads on REST and MCP. Submit a single uncompressed UTF-8
  JSON object with unique keys and a request ID for MCP tool calls.
- Merchant callbacks receive isolated inputs. Re-check approval, state,
  expiry, sensitive fields and negotiated payment handlers before returning
  a checkout result. Authorizers and approval hooks must leave inputs intact.
- Enforce the per-product option limit and a 4 MiB catalog projection
  limit. Follow the search cursor or split large lookup requests.

## [3.9.0] - 2026-12-21

### Added

- The experimental [UCP shopping adapter](docs/ucp.md) serves a business
  profile and a catalog through REST and stateless MCP. Platform profiles
  are pinned locally. Cart transfer, checkout and order reads require
  merchant handlers and explicit authorization. No routes activate on upgrade.
- Local Doctor checks the domain-root business profile with `--front-door`.
  Sites without UCP can skip this optional check with `--disable ucp`.
  Existing traffic counters recognize five fixed UCP labels.

## [3.8.0] - 2026-12-19

### Added

- [Doctor baselines](docs/release-review.md) compare a complete, caller-specific
  MCP listing with a reviewed contract. Capture and comparison never invoke
  business tools. Existing Doctor commands and JSON reports keep their format.
- The opt-in `@bdbrown4/agentgate/governance` module reports registered access
  and approval rules. The CLI summarizes and compares private reports offline.
- Federation inventory records the configured plan and startup imports,
  including disabled or failed attempts. Reading the inventory is passive.
  It grants no access and never changes the live switch.

These release review features are in preview. Keep reports in private storage.

## [3.7.0] - 2026-12-19

### Added

- The public connection card now also answers at
  `/.well-known/mcp/server-card.json`. The catalog keeps pointing to
  the canonical card. The hyphenated tool card retains its caller-specific
  permissions and cache policy.
- [Doctor](docs/doctor.md) supports independent `--domain-root` and
  `--registry <namespace/name>` checks. The registry lookup is opt-in,
  anonymous and compares a listing with the selected endpoint.
- [Remote server listings](docs/mcp-registry.md) can be prepared offline
  with `registry export` and `registry validate` or the TypeScript helpers
  `buildRegistryManifest` and `validateRegistryManifest`. Publishing stays
  under operator control.
- [Traffic counters](docs/public-documents.md) distinguish the alias and
  optionally count origin-root traffic for gateways mounted under a prefix.
  The documentation command builder includes both new Doctor checks.

## [3.6.0] - 2026-12-19

### Added

- Run [Doctor](docs/doctor.md) with `--storefront` or use
  `probeSite(url, { storefront: true })` for six opt-in checks. Doctor
  inspects product or menu item JSON-LD, offer details, sampled product
  names in the initial HTML and in linked Markdown, checkout instructions
  and declarative WebMCP forms. It never submits a form or calls a business
  tool. Default checks are unchanged.

### Documentation and demo

- The [Mentor Kitchen Supply demo](https://bdbrown4.github.io/agentgate/demo/)
  shows discovery links, catalog markup, checkout prerequisites and WebMCP
  forms before JavaScript runs. GitHub Pages serves static discovery files.
  Run the [Node showcase](demo/showcase/README.md) locally to test the
  MCP handshake and tool listing over HTTP.
- The [permissions guide](docs/permissions.md) clarifies hidden tool errors
  and optional scopes for resources and prompts. The WebMCP guide explains
  registration order and browser support. The Express, Next.js and
  quickstart examples now send the same JSON `Accept` header.

## [3.5.0] - 2026-12-18

### Added

- [Doctor](docs/doctor.md) reports machine-readable MCP discovery, text-only
  discoverability and connection readiness separately. Compare the initial
  HTML body with `llms.txt` and, with `--front-door`, the negotiated Markdown
  homepage. See whether this caller completed the handshake and `tools/list`.
- The CLI, JSON and `probeSite()` share these assessments. They reuse the
  probe's responses and leave check counts, exit rules and schema version 1
  intact. Client setup, consent and tool selection remain client decisions.
- The default discovery probe recognizes custom same-origin routes
  advertised with `rel="mcp"` or `rel="ai-catalog"`, including links
  with multiple relations.

## [3.4.0] - 2026-12-17

### Migration required for built-in OAuth

**Existing codes and tokens stop working.** Drain the old authorization
and resource servers together, upgrade all workers and require fresh
consent. Review ownership before migrating stored tasks or approvals.
Custom grants need a stable account subject and an `onRefresh` callback
to remain renewable. See the [3.4 migration checklist](docs/migration.md#upgrade-to-34)
and [OAuth state guide](docs/oauth-state.md).

### Security

- Required authentication now covers custom verifiers. Separate verified,
  anonymous and failed-credential quotas prevent a shared address from
  consuming a verified principal's allowance. JWKS retrieval shares a
  bounded request and backs off after failure.
- Built-in OAuth binds grants to the approver and client, checks current
  authorization on renewal, caps grant lifetime and revokes a family on
  refresh reuse. Live client registrations retain their slots.
  Introspection distinguishes user IDs from client IDs.
- A2A enforces principal IDs for private tasks and applies the same
  error disclosure policy to streaming and ordinary replies.
- MCP checks scope before tool validation. Resources and prompts accept
  optional scopes. Caller-specific discovery varies on both credential
  headers. Markdown and WebMCP preserve metadata as data.
- Federated tools use host-supplied annotation hints. Imported copy is
  bounded, timeout reporting is more precise and public destination
  validation covers additional special-purpose addresses.
- Doctor bounds HTML processing and restricts cross-origin requests to
  public HTTPS destinations. The original target remains operator-selected.

### Validation

- The built-in pattern matcher evaluates a bounded subset without native
  backtracking across repeated atoms. OpenAPI 3.0 imports normalize
  nullable types and exclusive numeric bounds. Large tool results have a
  separate validation budget with a server-side diagnostic on exhaustion.

## [3.3.0] - 2026-12-16

### Added

- [A2A reply helpers](docs/a2a-reply.md) let handlers honor requested
  output modes and return a single structured part when clients ask for
  JSON. Existing handlers keep their current behavior.
- `CatalogProduct.description` carries public product copy into both menu
  and product JSON-LD. Pass public item records only. Review any existing
  `description` fields on wider objects before upgrading.

## [3.2.0] - 2026-12-16

### Added

- [Federation controls](docs/federation.md#control-outbound-connections)
  apply to both MCP and A2A. An optional exact HTTPS origin list enables
  socket-level address checks on a dedicated Node transport.
- A live switch gates discovery and outbound exchanges. Starting with the
  switch off leaves a local gateway. An optional monitoring hook reports
  protocol, service namespace, operation, outcome and duration.
- Existing 3.1 configurations keep their transport behavior until configured.

## [3.1.0] - 2026-12-16

### Added

- [Federation](docs/federation.md) connects existing MCP servers and A2A
  agents through an optional `@bdbrown4/agentgate/federation` import.
  `createFederatedGateway` combines selected tools and skills with local
  handlers, with explicit access policies and per-service namespaces.
- Delegate A2A messages across 0.3 and 1.0 and continue, poll or cancel
  tasks using gateway-issued IDs. The gateway keeps native task handling.
- Read-only discovery, bounded JSON and SSE replies, isolated upstream
  sessions and service-provided headers. Existing installations make no
  outbound connections unless configured to federate.

## [3.0.0] - 2026-12-16

### Breaking changes

- An MCP tool must explicitly declare `public: true` or a nonempty list of
  scopes, including tools registered by plugins and OpenAPI imports.
  Registration rejects malformed scopes and scoped tools without an identity
  source. See [the migration guide](docs/migration.md) for the temporary
  2.x compatibility option.
- Newly generated configurations declare access policies. The guided
  protected starter requires `AGENT_API_KEY` and uses `starter:read`.
  Existing configuration files are preserved.

### Added

- Mark output properties with `"x-agentgate-compact": "omit"` to generate
  an optional response mode, schemas and guidance. Full results stay the
  default. Existing manual formatters keep control of their input and output.
- `agentgate check` reports missing policies during migration. OpenAPI
  imports accept an explicit per-operation `public` callback.
- The [support policy](docs/support.md) distinguishes stable APIs, supported
  protocol revisions, preview browser support and experimental payments.
- Both official MCP client lines now exercise compact responses against the
  advertised contract in the interoperability suite.

## [2.9.0] - 2026-12-16

### Added

- Doctor warns when a tool offers full and compact responses but leaves
  compact mode out of the tool description and applicable MCP instructions.
  The check uses the existing handshake and tool list. It makes no extra
  requests, calls no business tools and leaves the CLI exit status unchanged.

## [2.8.0] - 2026-12-16

### Added

- `agentgate efficiency` and `analyzeToolResult` measure a saved JSON payload,
  report duplicated records, image URLs and MCP text mirrors, and support an
  optional byte budget for CI. Reports omit the fixture’s values.
- `selectResponse` and `pickFields` let tool authors offer compact results on
  request. The full result remains the default. The helpers and analyzer are
  also available from `@bdbrown4/agentgate/efficiency`.

### Fixed

- Doctor checks the complete MCP tool listing against the tool card. It
  flags duplicate, missing or extra names and differences in input schemas,
  output schemas and annotations. Invalid RPC replies and incomplete listings
  can no longer produce a passing comparison. No business tools are called.

## [2.7.0] - 2026-12-16

### Added

- Tools can declare an [output schema](docs/validation.md#structured-tool-results). AgentGate advertises it in `tools/list`, the MCP tool card and structured WebMCP registrations. Successful results are checked after tool hooks. Tools without an output schema keep their previous behavior.
- A2A handlers receive optional `ctx.acceptedOutputModes` for messages and streams in both 0.3 and 1.0. Invalid mode lists return JSON-RPC error `-32602`.

### Fixed

- Malformed MCP JSON now returns HTTP 400 with the original JSON-RPC parse error `-32700` and a null ID.
- MCP POST honors `Accept` preferences, including exclusions and wildcards. SSE-only clients receive framed replies even without a progress token. Requests that accept neither JSON nor SSE receive HTTP 406 before a tool can execute. Clients should offer both types and read the response Content-Type.
- Streamed initialization retains its session ID. Notifications still receive an empty HTTP 202 response.

## [2.6.0] - 2026-12-16

### Added

- [`loadWebMcp`](docs/storefront.md#load-browser-tools) loads the advertised browser script, adds page-local tools and supports cancellation on navigation. The script supports `window.toolManager`, tool titles and the WebMCP read-only hint. The new `webMcp` options control cookies and structured results.
- A2A cards support `a2a.provider`, `a2a.documentationUrl` and explicit anonymous access metadata via `a2a.public`. The main card accepts a preference for plain JSON. GET and HEAD on the RPC endpoint report allowed methods and GET points to the card.

### Fixed

- WebMCP now accepts both JSON and SSE responses and matches replies to the request ID. Responses over 16 MiB are rejected.
- The caller-specific MCP tool card converts Standard Schema inputs the same way as `tools/list` and the browser script.

## [2.5.2] - 2026-12-16

### Documentation

- The README opens with a $20 sourdough quote from Rustbelt Bakehouse.
  The [case study](docs/rustbelt-bakehouse.md) traces the three tool calls
  and the bakery’s Next.js, Firestore and WebMCP integration.
- SDK behavior is unchanged from 2.5.1.

## [2.5.1] - 2026-12-16

### Fixed

- Failed early JWKS refreshes retain cached keys only until the original
  expiry. Unresolved key IDs return 401 while the cache is fresh. A token
  with a key ID requires an exact match.
- Rate-limited routes check address capacity before OAuth, JWT or custom
  verification. Concurrent checks reserve local capacity. Successful
  identities keep separate quotas. An exhausted address can receive 429
  before its next credential is evaluated.
- The metadata transport excludes local-use NAT64 and the historical
  IPv4-translated range. Mapped IPv4 addresses still follow IPv4 policy.

### Compatibility

- Unknown string formats are annotations by default. Supported formats
  remain enforced. For the 2.5.0 behavior, supply `{ strictFormats: true }`
  as the fourth argument to `validateJsonSchema`. The [validation guide](docs/validation.md)
  covers OpenAPI formats and examples of quantified groups that still
  require a custom validator.

## [2.5.0] - 2026-12-16

### Added

- Set `auth.oauth.store` to share built-in OAuth registrations, codes and
  tokens across workers and restarts. Code exchange and refresh rotation
  require atomic consumption. The default remains private memory.
- JWT verification refreshes remote keys on a new key ID, shares concurrent
  fetches and limits early refresh frequency with `jwksRefreshCooldownMs`.
- Authenticated routes count requests by verified identity across OAuth
  and JWT renewals. Static keys keep their own limits.

### Fixed

- Redis list and clear use cursor-based SCAN and bounded deletion batches.
  PostgreSQL and SQLite expiry cleanup preserves concurrent replacements.
- Plain JSON Schema validation now enforces patterns, supported formats,
  constants, local references and all three composition keywords. WebMCP
  uses the same Standard Schema conversion as MCP.
- IPv6 and embedded IPv4 address handling now uses Node's native address
  checks in place of custom expansion.

### Upgrading

- Read [OAuth storage](docs/oauth-state.md) before opting in. Switching
  stores requires re-registration and authorization. Direct callers using
  persistent storage should await `verifyAsync`.
- Check [input validation](docs/validation.md) for imported schemas. Calls
  that previously passed because constraints were ignored can now fail.
  Use a custom validator for formats or assertions outside the subset.
- Custom Redis clients need `scan` for list and clear.

## [2.4.0] - 2026-12-15

### Security

- MCP checks the destination host and any supplied Origin before request
  handling. A mismatch returns HTTP 403. Native clients can still omit Origin.
  If your deployment uses host aliases, add them to `mcp.allowedHosts`. List
  cross-origin browser clients explicitly in `cors.origins`, even if you use
  wildcard CORS for public documents.
- Private-network preflight approval now defaults to off. Enable
  `cors.allowPrivateNetwork` only for explicitly listed origins that need it.

### Documentation

- Clarify that anonymous callers receive no scopes, lead with Doctor and
  installation, and move the Savant walkthrough to the ContextMax demo.

### Fixed

- The static demo loads its browser gateway at the page origin. The storefront
  and console use that gateway and the WebMCP check verifies the public tools.
  The Pages build now checks the compiled module and its MCP tool list.

## [2.3.0] - 2026-12-15

### Added

- Set `mcp.instructions` to share public workflow guidance through both `initialize` and `server/discover`. Omitted or blank instructions keep the existing site greeting.
- Set `hideInventoryLevel` on a catalog product to publish availability without disclosing an exact count. This works on menus and standalone product pages.

## [2.2.0] - 2026-12-15

### Added

- Page-specific discovery links and browser-safe Markdown negotiation with optional UTF-8 token estimates. Guide routes can opt into estimates too.
- Explicit HEAD handling for discovery documents and the Next adapter, including Next's automatic forwarding to GET.
- Public catalog JSON-LD, escaped script data and declarative WebMCP form attributes for shopper-reviewed fields.
- Selective anonymous document reads, typed content signals and bounded hourly request counts. All three require explicit adoption.
- Optional Doctor `--front-door` and `--origin` checks for HTML, GET and HEAD consistency, negotiated Markdown and browser-origin access.

See [the upgrade guide](docs/compatibility.md#upgrading-from-21-to-22) for opt-in settings and rollback.

## [2.1.0] - 2026-12-15

Existing routes, options, adapters and defaults keep their behavior.
See the [compatibility guide](docs/compatibility.md#adopting-21) for
adoption and rollback.

### Added

- `agentgate doctor <site-url>` (and the `probeSite(url, options)` API): probe a
  deployed site's discovery end to end - homepage links and where they were
  found (body link, head metadata, HTTP header, conventional fallback), guide,
  catalog and card responses, catalog media types, the MCP handshake
  (`server/discover` or legacy `initialize`) and `tools/list`. It reports
  stable check ids with status/expected/observed/remediation, honors
  `--json`, bounds every request (timeout, redirects, response size), stays on
  the site origin unless allowed, never calls a business tool, and exits
  0/1/2. See the [Doctor guide](docs/doctor.md).
- Public agent guides, opt-in via `guides`: `/agents` (HTML), `/agents.md`
  (Markdown) and a rich `/llms.txt`, all built from the anonymous view
  (`buildPublicDescription` + `renderAgentsPage`/`renderAgentsMarkdown`/
  `renderLlmsTxtGuide`). Hosts keep their existing routes and layouts.
- Host-page discovery helpers: `discoveryLinks`, `agentDiscoveryHeaders`
  (merges `Link`/`Vary` without duplicating), `agentHeadTags`, `agentNotice`
  and `prefersMarkdown`. They never load `/webmcp.js` - browser registration
  stays the host's decision.
- Tool `title` and MCP `annotations` on `McpTool` (`McpToolAnnotations`),
  advertised in `tools/list` and the tool card, explicit `false` values kept.
  They are descriptive only: authorization, approval and scope decisions never
  read them.
- The standard MCP connection card (SEP-2127) at `/mcp/server-card`: public,
  cacheable, caller-independent - distinct from the caller-specific tool card.
  `mcp.serverCardUrl` lets a host advertise its own card URL in the catalog.

### Changed

- The AI Catalog's MCP entry points at the standard connection card instead of
  the caller-specific tool card.
- Card protocol metadata is derived from the SDK's supported revisions:
  `protocolVersion` is `MCP_MODERN_VERSION` and cards list
  `supportedProtocolVersions` (was a hard-coded `2025-06-18`).
- The catalog's llms.txt entry is `text/markdown`, matching what `/llms.txt`
  serves (was `text/plain`); the A2A agent card is served as
  `application/a2a-agent-card+json`, matching the catalog.
- `/agents` negotiates Markdown by weighted `Accept` (RFC 9110), always sends
  `Vary: Accept`, answers HEAD, and falls through to HTML for ties and
  wildcards. JSON APIs, cards and fixed documents are untouched.

### Fixed

- The package `exports` entries also declare a `default` condition, so CommonJS
  tooling that resolves the ESM entry without the `import` condition (for
  example a Next.js config loader) can resolve `@bdbrown4/agentgate` instead of
  failing with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

## [2.0.3] - 2026-12-14

### Fixed

- Long-running MPP payments no longer lose a paid order when fulfillment
  outlives the claim: the claim is renewed while fulfillment is in progress
  (through handler execution, complete response-body consumption and the
  durable outcome write), renewals are serialized with completion, and a
  refused final write serves the recorded outcome instead of the worker's own
  content. A duplicate delivery after settlement is answered from the stored
  receipt instead of being re-executed.
- A completion write that is delayed past the lease no longer lets a retry
  deliver the paid order twice: the claim is kept through the durable record,
  and the record's compare-and-set retries while the same worker still owns
  the claim (a concurrent renewal of the same claim is not an ownership
  loss), so the first delivery's outcome is the one that is served.
- MPP completion can no longer starve behind its own heartbeat: renewals
  move a separate claim marker (`mpp:claim:<id>`) and never rewrite the
  outcome record, so a completion write cannot lose a compare-and-set to the
  owner's renewals. The claim's timestamp is frozen at takeover, and a
  completion is refused only when the record really changed.
- MPP stale claim takeover is closed: the claim marker is the authoritative
  lease, and a takeover is a compare-and-set against the exact marker value
  the retry observed, so any intervening heartbeat renewal invalidates a
  takeover based on an older read - a delayed read can only delay a takeover,
  never authorize one. A retry that loses the transition gets `in_progress`
  and starts no second delivery; a failed transition or storage error fails
  closed and leaves a recoverable state. A non-pending outcome (a failed
  delivery) is retried without waiting for its old lease to expire, while a
  pending one still requires a genuinely expired lease.
- MPP concurrent recovery from a failed delivery can no longer supersede a
  successor: the failed record keeps the claim token of the attempt that
  failed, and a retry may recover promptly only while the marker still holds
  that token (or is gone). A marker held by a newer owner counts as a live
  lease until it expires, so a stale retry that read the failure can never
  displace the successor's marker - not even transiently - and the
  successor keeps renewing throughout. Legacy failures without an owner
  token take the conservative path. Covered by deterministic HTTP and MCP
  tests that suspend the losing retry across a heartbeat and require one
  accepted payment, exactly two callbacks including the initial failure,
  continued renewal by the winner, `in_progress` for the later retry and a
  stable replay of the same result.
- MPP heartbeat cleanup now spans the whole ownership lifetime: a failure
  callback that throws, a refusing store, or a serialization error can no
  longer leave a renewal running after the response. A throwing
  `onDeliveryFailure` parks the accepted payment for refund review (never
  promising a retry that may double-charge), the original receipt is kept,
  and every exit path returns a stable public outcome with no internal
  exception text.
- A payment that was accepted but whose outcome write was interrupted is
  rebuilt from the durable receipt (`mpp:accepted:<id>`) instead of being
  stranded as `in_progress` or charged again, and a used-key that still
  exists beside an existing outcome recovers that outcome instead of
  re-running the payment method.
- A MemoryStore expires entries with bounded cleanup backed by a deadline
  index, and sweeps on an unref'd idle timer, so expired records are released
  without a scan of every stored key and without pinning the process open.
- Destructive MCP session deletion requires verified ownership: an
  authenticated session can be ended only by the principal that created it,
  and an anonymous session cannot be ended by DELETE at all (a session id is
  a shared bearer value), so it ends by idle expiry instead.
- The release version has a single source of truth, and a mismatch between
  package.json and src/version.ts now blocks packaging.

### Added

- `agentgate --version` / `agentgate version` CLI command.
- Regression tests for the MPP claim/delivery, MemoryStore expiry, anonymous
  MCP ownership and version-mismatch behaviors.

## [2.0.2] - 2026-12-14

### Security

- A downgrade to the 2.0.1 journal keys is refused (exit 3) while the
  operation journal holds settled or unresolved operations, so a rollback
  cannot re-capture an already-paid order. 2.0.1 started on an already
  migrated journal captures nothing.

### Fixed

- Payment status is reconstructed from the provider key when no receipt was
  stored, instead of reporting `needs-reconcile` forever.

### Added

- `agentgate operations-migrate` CLI: migrate the operation journal between
  stores (sqlite, redis, postgres) and directions, dry run by default.

## [2.0.1] - 2026-12-13

A security patch for the independent Review 4 findings. No exported API was
removed; several defaults and refusals are stricter (see migration notes).

### Security

- Payments require an identified, independent approver; anonymous or
  self-issued grants authorize nothing. Approval decisions refuse a state
  store without atomic `compareAndSet`.
- AP2 mandates and key bindings must carry `exp`.
- Client metadata documents (CIMD) are off by default and, when enabled, are
  fetched with a bounded policy (https, no redirects, deadline, size cap,
  public hosts, optional allowlist).
- An unknown payment outcome is never cancelled away; a failed payment has one
  stable outcome; stored terms outlive reservation TTLs.
- ACP `Idempotency-Key` claims are atomic (`incr`), so two workers can never
  execute one key.
- MCP cancellation is scoped to the authenticated owner, session and request.
- Pending approvals are capped per principal (`approvals.pendingLimit`, 10).
- Budget reservations refuse id reuse with different terms; budget
  transitions require `compareAndSet`; a policy that configures any limit
  refuses an unlisted currency (unless `allowUnconfiguredCurrencies`), and
  settled spend counts for the whole window.
- A dispatched payment consumes its ToolPolicy use, and an `ask` decision
  with no approval channel is a refusal.
- A simulated payment method refuses to run when `NODE_ENV=production`
  unless it sets `allowInProduction`.
- A Redis conditional update without a ttl preserves the remaining lifetime.
- Approval decisions fail closed without an authenticated approver
  (`approvals.allowAnonymousDecisions` opts out, for development only).
- Paid MPP requests are bound to their request body; a failed or interrupted
  delivery is recoverable under the same credential without a second charge,
  with durable pending/failed/delivered/refund-review states.
- Receipts and reconciliation require proven ownership, even when the
  operation journal entry is unavailable or expired.

### Fixed

- The ContextMax corpus is pinned to LF (`.gitattributes`), so a Windows
  checkout no longer fails the strict loader against the byte-hashed
  manifest.

## [2.0.0] - 2026-12-12

A compatible major release: the gateway gains a policy layer, a long-context
reference workflow, and durable audit appends. Nothing was removed.

### Added

- `ToolPolicy` + `policyPresets`: ordered allow/ask/deny rules with presets
  (`readOnly`, `askEveryTime`, `allowOnce`, `timeLimited`, `bounded`,
  `denied`), explicit-deny precedence, exact-over-wildcard specificity,
  expiry, shared and per-principal use limits, and immediate pause/resume/revoke.
- `demo/contextmax/reconcile`: a complete long-context workflow - 41-document
  synthetic corpus with a manifest and digest, a fail-closed loader with
  coverage probes, one whole-corpus Savant request, deterministic verification
  of dates/pricing/credit/citations, a pre-registered BM25 retrieval baseline,
  offline replay, and an approval-gated reservation change with receipts.
- `scripts/pack-examples.mjs`: packs the workspace and repoints both consumer
  examples at the exact artifact (`npm run pack:examples[:check]`).
- `examples/production` audit sink: `fsyncPerAppend` option (default `true`).

### Changed

- The MCP server card is built per caller (same decision as `tools/list`);
  a sent-but-invalid key gets 401.
- Audit appends fsync before reporting an event durable (see migration notes).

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

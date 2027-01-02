# SDK reference by language

Find a name in any language and read across to the equivalent API. For example, a Python application can serve `/mcp` with `AgentGateway`, reuse the verified principal with `require_auth` and inspect another deployment with `Doctor.check`. All three execute in Python. On the documentation site, select **Compare** to keep any two SDKs side by side across the page.

This is a task and symbol index. Function arguments, return types and host adapters follow each language. The [TypeScript API reference](https://bdbrown4.github.io/agentgate/reference/) includes the npm signatures and type-only exports. The [language guide](https://bdbrown4.github.io/agentgate/docs/languages/) has installation and runnable examples for all five SDKs.

[Compare gateway settings](native-configuration.md) before moving an existing configuration. [Follow the same quote on the wire](native-protocols.md) to compare the requests and replies across all five implementations.

## Read the names

| Language | Import conventions in this guide |
| --- | --- |
| TypeScript | Import from `@bdbrown4/agentgate` or the subpath in the entry point index. Some helpers appear in both. |
| Python | Use `agentgate_connect`. The three payments sections use `agentgate_connect.payments`. `Request`, `JSONResponse` and `PlainTextResponse` are Starlette types. |
| .NET | Use `AgentGate.Connect` and `AgentGate.Connect.Payments`. Use ASP.NET Core types for routing and HTTP responses. |
| Go | Use packages under `github.com/bdbrown4/agentgate/sdks/go`. The three payment tables omit the `payments.` prefix. |
| Rust | Use `agentgate_connect`. The submodules `auth`, `approval`, `federation`, `governance`, `openapi`, `schema` and `ucp` live under `gateway`. The payment tables omit `payments::`. Enable `state-sqlite`, `state-redis` or `state-postgres` to use that driver. |

`g` means the gateway instance. A bare type points to its constructor or implementation. `Display` is Rust's formatting trait. A row with a host adapter or option tells you where the same integration work belongs. Configure the content type, status and serialization policy explicitly when using framework response writers.

## TypeScript entry points

The index covers **22 entry points** and **154 distinct runtime exports**. A re-export has one row even when multiple modules provide it. The [reference check](../connect/check-sdk-reference.mjs) loads the built package, checks the entry point list and requires a mapping for every runtime export. The [native reference check](../connect/guide_reference.py) resolves the SDK names in the other four columns against local packages. It skips framework adapters. These checks catch missing names. The [release checks](../connect/RELEASING.md) exercise behavior independently.

| Import path | Use it for |
| --- | --- |
| `@bdbrown4/agentgate` | Gateway, identity, tools, discovery, Doctor, in-memory state and supporting helpers. |
| `@bdbrown4/agentgate/testing` | [Assess search quality](search-quality.md), [check read-only results](contract-testing.md) and [exercise transaction recovery](transactions.md) across routes. |
| `@bdbrown4/agentgate/transactions` | [Bind a purchase to approved terms](transactions.md) and reconcile ambiguous effects. |
| `@bdbrown4/agentgate/baseline` | Capture a caller's reviewed MCP contract or compare a deployment with one. |
| `@bdbrown4/agentgate/governance` | Read and compare private records of the policies a host registered. |
| `@bdbrown4/agentgate/federation` | Import existing MCP tools and A2A skills and review the resulting inventory. |
| `@bdbrown4/agentgate/efficiency` | Measure responses and select or project compact results. |
| `@bdbrown4/agentgate/markdown` | Negotiate Markdown and return the correct representation headers. |
| `@bdbrown4/agentgate/webmcp` | Load and manage tools in a WebMCP-capable browser. |
| `@bdbrown4/agentgate/forms` | Describe browser form actions and parameters. |
| `@bdbrown4/agentgate/ucp` | Publish a merchant profile and opt in to selected commerce operations. |
| `@bdbrown4/agentgate/catalog-markup` | Render product and menu JSON-LD. |
| `@bdbrown4/agentgate/signals` | Publish the site's machine-readable content preferences. |
| `@bdbrown4/agentgate/traffic` | Count [HTTP requests](public-documents.md) by route or [MCP operations](mcp-analytics.md) by method, protocol, source and outcome. Both use UTC hours. |
| `@bdbrown4/agentgate/public-documents` | Serve selected public documents across origins. |
| `@bdbrown4/agentgate/express` | Mount the gateway in Express. |
| `@bdbrown4/agentgate/next` | Export route handlers from Next.js. |
| `@bdbrown4/agentgate/node` | Adapt Node HTTP streams to Fetch requests and responses. |
| `@bdbrown4/agentgate/state/redis` | Use Redis for shared state. |
| `@bdbrown4/agentgate/state/postgres` | Use PostgreSQL for shared state. |
| `@bdbrown4/agentgate/state/sqlite` | Use SQLite for state local to a machine. |
| `@bdbrown4/agentgate/payments` | Experiment with merchant-owned payment, checkout, consent and delivery. |

## Build and mount a gateway

The language owns the HTTP boundary. Use [Choose your language](https://bdbrown4.github.io/agentgate/docs/languages/) for the first quote and [AgentGate Connect](connect.md) for a separate private upstream. An adapter row shows the equivalent host task. Express, Next.js and Node streams are JavaScript-specific. A native application never starts one of those frameworks.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `createAgentGateway` | `AgentGateway` | `AgentGateway` | `gateway.New` | `AgentGateway::new` |
| `AgentGateway` | `AgentGateway` | `AgentGateway` | `gateway.Gateway` | `AgentGateway` |
| `ConfigurationError` | `ConfigurationError` | `ArgumentException` | `error from gateway.New` | `gateway::GatewayError` |
| `defineConfig` | `AgentGateway keyword arguments` | `GatewayOptions` | `gateway.Options` | `gateway::Options` |
| `resolveOptions` | `AgentGateway constructor` | `AgentGateway constructor` | `gateway.New` | `AgentGateway::new` |
| `expressMiddleware` | `ASGI mount` | `g.Map` | `http.ServeMux.Handle` | `axum::Router` |
| `nextHandlers` | `ASGI application` | `g.HandleAsync` | `g.ServeHTTP` | `g.handle` |
| `nodeHandler` | `ASGI application` | `g.HandleAsync` | `http.Handler` | `g.router` |
| `toWebRequest` | `Starlette Request` | `HttpRequest` | `*http.Request` | `axum::extract::Request` |
| `writeWebResponse` | `ASGI send` | `HttpResponse` | `http.ResponseWriter` | `IntoResponse` |
| `json` | `JSONResponse` | `HttpResponse.WriteAsJsonAsync` | `json.NewEncoder` | `axum::Json` |
| `text` | `PlainTextResponse` | `HttpResponse.WriteAsync` | `io.WriteString` | `String` |

## Authorize a call

[Register a plugin](native-plugins.md) to group related tools under one owner and follow the lifecycle of a registration.

Use [native identity](native-identity.md) to authenticate host requests. The scope test accepts an already verified principal. An approval or policy decision can still block a scoped call. [Tool parsing](native-tools.md) explains how native tools accept a schema and an optional parser. Standard Schema v1 objects belong to JavaScript. Other runtimes have explicit parser slots so there is no JavaScript detection step.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `authenticate` | `g.require_auth` | `g.RequireAuthAsync` | `g.RequireAuth` | `g.require_auth` |
| `hasScopes` | `Principal.permits` | `Principal.Has` | `gateway.Principal.Has` | `gateway::Principal::has` |
| `jwtAuthenticator` | `JwtAuthenticator` | `JwtAuthenticator` | `gateway.NewJWTAuthenticator` | `auth::JwtAuthenticator` |
| `introspectionAuthenticator` | `IntrospectionAuthenticator` | `IntrospectionAuthenticator` | `gateway.NewIntrospectionAuthenticator` | `auth::IntrospectionAuthenticator` |
| `OAuthServer` | `OAuthServer` | `OAuthServer` | `gateway.NewOAuthServer` | `gateway::OAuthServer` |
| `RateLimiter` | `RateLimiter` | `RateLimiter` | `gateway.NewRateLimiter` | `gateway::RateLimiter` |
| `ApprovalGate` | `ApprovalGate` | `ApprovalGate` | `gateway.NewApprovalGate` | `approval::ApprovalGate` |
| `ToolPolicy` | `ToolPolicy` | `ToolPolicy` | `gateway.NewToolPolicy` | `policy::ToolPolicy` |
| `policyPresets` | `PolicyRule class methods` | `PolicyRule static methods` | `gateway.ReadOnly and peers` | `policy::PolicyRule` |
| `validateJsonSchema` | `validate_json_schema` | `GatewaySchema.Validate` | `gateway.Validate` | `schema::validate` |
| `isStandardSchema` | `parse_input option` | `GatewayTool.ParseInput` | `gateway.Tool.ParseInput` | `g.tool_with_parser` |
| `Registry` | `Registry` | `Registry<T>` | `gateway.Registry` | `gateway::Registry` |
| `RegistryConflictError` | `RegistryConflictError` | `RegistryConflictException` | `gateway.RegistryConflictError` | `gateway::RegistryConflictError` |
| `importOpenApiTools` | `import_openapi_tools` | `OpenApi.Import` | `gateway.ImportOpenAPITools` | `openapi::import_openapi_tools` |

## Store state and reconcile work

[Journals and other shared state](operations.md) needs the same namespace, expiry semantics and atomic operations on every worker. Pick a backend before enabling refresh grants, durable approvals or paid operations. Driver options, pool lifetimes and the error type follow the host language.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `MemoryStore` | `MemoryStore` | `MemoryStore` | `state.NewMemoryStore` | `state::MemoryStore` |
| `createRedisStore` | `RedisStore` | `RedisStateStore` | `state.NewRedisStore` | `state::RedisStore` |
| `createPostgresStore` | `PostgresStore` | `SqlStateStore.Postgres` | `state.NewPostgresStore` | `state::PostgresStore::postgres` |
| `createSqliteStore` | `SQLiteStore` | `SqlStateStore.SQLite` | `state.NewSQLiteStore` | `state::SqliteStore::sqlite` |
| `OperationJournal` | `OperationJournal` | `OperationJournal` | `gateway.NewOperationJournal` | `operations::OperationJournal` |
| `OperationConflictError` | `OperationConflictError` | `OperationConflictException` | `gateway.ErrOperationConflict` | `operations::OperationError::Conflict` |
| `OperationTransitionError` | `OperationTransitionError` | `OperationTransitionException` | `gateway.ErrOperationTransition` | `operations::OperationError::Transition` |
| `stableStringify` | `stable_stringify` | `Arguments.StableStringify` | `gateway.StableStringify` | `operations::stable_stringify` |
| `hashArguments` | `hash_arguments` | `Arguments.HashArguments` | `gateway.HashArguments` | `operations::hash_arguments` |

## Serve discovery and A2A

The [discovery guide](native-discovery.md) separates the public connection card from the caller-specific tool card. Keep the latter private. Choose a [reply mode](a2a-reply.md) before you build A2A parts. Reuse a shared task store when the next request can reach a different instance.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `AI_CATALOG_TYPE` | `AI_CATALOG_TYPE` | `AgentGateway.AiCatalogType` | `gateway.CatalogType` | `gateway::AI_CATALOG_TYPE` |
| `MCP_SERVER_CARD_TYPE` | `MCP_SERVER_CARD_TYPE` | `AgentGateway.McpServerCardType` | `gateway.ServerCardType` | `gateway::MCP_SERVER_CARD_TYPE` |
| `A2A_AGENT_CARD_TYPE` | `A2A_AGENT_CARD_TYPE` | `AgentGateway.A2AAgentCardType` | `gateway.AgentCardType` | `gateway::A2A_AGENT_CARD_TYPE` |
| `SERVER_CARD_SCHEMA_URL` | `SERVER_CARD_SCHEMA_URL` | `AgentGateway.ServerCardSchemaUrl` | `gateway.ServerCardSchemaURL` | `gateway::SERVER_CARD_SCHEMA_URL` |
| `documentPaths` | `DOCUMENT_PATHS` | `AgentGateway.DocumentPaths` | `gateway.DocumentPaths()` | `gateway::DOCUMENT_PATHS` |
| `buildAiCatalog` | `build_ai_catalog` | `g.Catalog` | `g.Catalog` | `g.catalog` |
| `mcpServerCardUrl` | `mcp_server_card_url` | `g.McpServerCardUrl` | `g.MCPServerCardURL` | `g.mcp_server_card_url` |
| `buildMcpConnectionCard` | `build_mcp_connection_card` | `g.ConnectionCard` | `g.ConnectionCard` | `g.connection_card` |
| `buildMcpServerCard` | `build_mcp_server_card` | `g.ToolCard` | `g.ToolCard` | `g.tool_card` |
| `buildAgentCard` | `build_agent_card` | `g.AgentCard` | `g.Agent.Card` | `g.agent_card` |
| `MemoryTaskStore` | `MemoryTaskStore` | `MemoryTaskStore` | `gateway.MemoryTaskStore` | `gateway::MemoryTaskStore` |
| `createStateTaskStore` | `StateTaskStore` | `StateTaskStore` | `gateway.StateTaskStore` | `gateway::StateTaskStore` |
| `a2aReplyModes` | `a2a_reply_modes` | `A2AReply.Modes` | `gateway.A2AReplyModes` | `gateway::a2a_reply_modes` |
| `a2aReplyParts` | `a2a_reply_parts` | `A2AReply.Parts` | `gateway.A2AReplyParts` | `gateway::a2a_reply_parts` |
| `createMcpAnalytics` | `McpAnalytics` | `McpAnalytics` | `gateway.NewMCPAnalytics` | `gateway::McpAnalytics` |
| `createAgentCounter` | `AgentCounter` | `AgentCounter` | `gateway.NewAgentCounter` | `gateway::AgentCounter` |
| `publicDocumentHandler` | `public_document_handler` | `g.PublicDocumentHandler` | `g.PublicDocumentHandler` | `g.public_document_handler` |

## Add discovery to a page

Use a [page-specific Markdown alternate](native-discovery.md) on product pages. Add the discovery tags to HTML before delivery. Merge HTTP Link and Vary fields with values the host already set. A site can publish agent instructions without running a tool.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `discoveryLinks` | `discovery_links` | `g.DiscoveryLinks` | `g.DiscoveryLinks` | `g.discovery_links` |
| `agentHeadTags` | `agent_head_tags` | `g.HeadTags` | `g.HeadTags` | `g.head_tags` |
| `agentDiscoveryHeaders` | `agent_discovery_headers` | `g.DiscoveryHeaders` | `g.DiscoveryHeaders` | `g.discovery_headers` |
| `agentNotice` | `agent_notice` | `g.AgentNotice` | `g.AgentNotice` | `g.agent_notice` |
| `agentRobotsTxt` | `agent_robots_txt` | `g.RobotsTxt` | `g.RobotsTxt` | `g.robots_txt` |
| `catalogLinkTag` | `catalog_link_tag` | `g.CatalogLinkTag` | `g.CatalogLinkTag` | `g.catalog_link_tag` |
| `escapeHtml` | `escape_html` | `AgentGateway.EscapeHtml` | `gateway.EscapeHTML` | `gateway::escape_html` |
| `parseLinkHeader` | `parse_link_header` | `AgentGateway.ParseLinkHeader` | `gateway.ParseLinkHeader` | `gateway::parse_link_header` |
| `mergeLinkHeader` | `merge_link_header` | `AgentGateway.MergeLinkHeader` | `gateway.MergeLinkHeader` | `gateway::merge_link_header` |
| `mergeVary` | `merge_vary` | `AgentGateway.MergeVary` | `gateway.MergeVary` | `gateway::merge_vary` |
| `buildPublicDescription` | `build_public_description` | `g.BuildPublicDescription` | `g.PublicDescription` | `g.public_description` |
| `renderAgentsMarkdown` | `render_agents_markdown` | `AgentGateway.RenderAgentsMarkdown` | `gateway.RenderAgentsMarkdown` | `gateway::render_agents_markdown` |
| `renderAgentsPage` | `render_agents_page` | `AgentGateway.RenderAgentsPage` | `gateway.RenderAgentsPage` | `gateway::render_agents_page` |
| `renderLlmsTxt` | `render_llms_txt` | `AgentGateway.RenderLlmsTxt` | `gateway.RenderLLMSTxt` | `gateway::render_llms_txt` |
| `renderLlmsTxtGuide` | `render_llms_txt_guide` | `AgentGateway.RenderLlmsTxtGuide` | `gateway.RenderLLMSTxtGuide` | `gateway::render_llms_txt_guide` |
| `estimateMarkdownTokens` | `estimate_markdown_tokens` | `AgentGateway.EstimateMarkdownTokens` | `gateway.EstimateMarkdownTokens` | `gateway::estimate_markdown_tokens` |
| `markdownHeaders` | `markdown_headers` | `AgentGateway.MarkdownHeaders` | `gateway.MarkdownHeaders` | `gateway::markdown_headers` |
| `markdownPage` | `markdown_page` | `AgentGateway.MarkdownPageAsync` | `gateway.MarkdownPage` | `gateway::markdown_page` |
| `prefersMarkdown` | `prefers_markdown` | `AgentGateway.PrefersMarkdown` | `gateway.PrefersMarkdown` | `gateway::prefers_markdown` |
| `contentSignal` | `content_signal` | `ContentSignals.ContentSignal` | `gateway.ContentSignal` | `storefront::content_signal` |
| `contentSignalHeaders` | `content_signal_headers` | `ContentSignals.Headers` | `gateway.ContentSignalHeaders` | `storefront::content_signal_headers` |

## Render a catalog and load WebMCP

Each native server generates its own page and tool descriptors and ships the browser assets. In a browser, `loadWebMcp` and `webMcpManager` are JavaScript exports from the same bundled ES module in every package. The two rows list how to obtain the module source from a server. Mount it as JavaScript before importing it on a page. The separate `webMcpScript` row produces the tool script. See [Catalogs and forms](storefront.md).

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `catalogProductJsonLd` | `catalog_product_json_ld` | `CatalogMarkup.ProductJsonLd` | `gateway.CatalogProductJSONLD` | `storefront::catalog_product_json_ld` |
| `catalogMenuJsonLd` | `catalog_menu_json_ld` | `CatalogMarkup.MenuJsonLd` | `gateway.CatalogMenuJSONLD` | `storefront::catalog_menu_json_ld` |
| `serializeJsonLd` | `serialize_json_ld` | `CatalogMarkup.SerializeJsonLd` | `gateway.SerializeJSONLD` | `storefront::serialize_json_ld` |
| `webMcpForm` | `WebMcpForm` | `WebMcpForm` | `gateway.NewWebMCPForm` | `storefront::WebMcpForm` |
| `webMcpScript` | `web_mcp_script` | `g.WebMcpScript` | `g.WebMCPScript` | `g.web_mcp_script` |
| `loadWebMcp` | `web_mcp_loader()` | `AgentGateway.WebMcpLoader()` | `gateway.WebMCPLoader()` | `gateway::web_mcp_loader()` |
| `webMcpManager` | `web_mcp_loader()` | `AgentGateway.WebMcpLoader()` | `gateway.WebMCPLoader()` | `gateway::web_mcp_loader()` |

## Review imports and upstream changes

[Federation](native-federation.md) consumes explicit upstream addresses and local policies. Inventory capture and comparison are operator tasks. [Registry export](native-openapi.md) prepares a file. Publishing a listing is a separate action.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `createFederatedGateway` | `create_federated_gateway` | `Federation.CreateGatewayAsync` | `gateway.NewFederatedGateway` | `federation::create_federated_gateway` |
| `planFederation` | `plan_federation` | `Federation.Plan` | `gateway.PlanFederation` | `federation::plan_federation` |
| `createFederationInventory` | `FederationInventory` | `FederationInventory` | `gateway.NewFederationInventory` | `federation::FederationInventory` |
| `compareFederationInventories` | `compare_federation_inventories` | `FederationInventory.Compare` | `gateway.CompareFederationInventories` | `federation::compare_federation_inventories` |
| `REGISTRY_SCHEMA_URL` | `REGISTRY_SCHEMA_URL` | `RegistryManifest.SchemaUrl` | `registry.SchemaURL` | `registry::SCHEMA_URL` |
| `buildRegistryManifest` | `build_registry_manifest` | `RegistryManifest.Build` | `registry.BuildManifest` | `registry::build_registry_manifest` |
| `validateRegistryManifest` | `validate_registry_manifest` | `RegistryManifest.Validate` | `registry.ValidateManifest` | `registry::validate_registry_manifest` |

## Inspect and compare deployments

[Doctor](native-doctor.md) is native in all five languages. The default inspection counts business tools without calling them. A capture records a caller-specific contract. [Governance](release-review.md) examines the host's registered rules and produces a different private report. Response size analysis accepts existing tool output offline.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `runReadOnlyContract` | `testing.run_read_only_contract` | `Testing.ReadOnlyContract.RunAsync` | `contract.RunReadOnly` | `testing::run_read_only_contract` |
| `ContractFailure` | `testing.ContractFailure` | `Testing.ContractFailure` | `contract.Failure` | `testing::ContractFailure` |
| `runTransactionContract` | `testing.run_transaction_contract` | `Testing.TransactionContract.RunAsync` | `contract.RunTransaction` | `testing::run_transaction_contract` |
| `TransactionContractFailure` | `testing.TransactionContractFailure` | `Testing.TransactionContractFailure` | `contract.TransactionFailure` | `testing::TransactionContractFailure` |
| `transactionClaim` | `transactions.transaction_claim` | `TransactionJournal.Claim` | `transactions.Claim` | `transactions::transaction_claim` |
| `TransactionJournal` | `transactions.TransactionJournal` | `TransactionJournal` | `transactions.NewJournal` | `transactions::TransactionJournal` |
| `TransactionError` | `transactions.TransactionError` | `TransactionException` | `transactions.ErrConflict and peers` | `transactions::TransactionError` |
| `assessSearchQuality` | `doctor.assess_search_quality` | `Doctor.AssessSearchQuality` | `doctor.AssessSearchQuality` | `doctor::assess_search_quality` |
| `probeSite` | `Doctor.check` | `Doctor.CheckAsync` | `doctor.Check` | `Doctor::check` |
| `formatDoctorReport` | `DoctorReport.format` | `DoctorReport.Format` | `doctor.Report.String` | `doctor::Report Display` |
| `DoctorUsageError` | `ValueError` | `ArgumentException` | `error from doctor.Check` | `doctor::OptionsError` |
| `BaselineError` | `BaselineError` | `BaselineException` | `doctor.BaselineError` | `doctor::BaselineError` |
| `captureBaseline` | `capture_baseline` | `Doctor.CaptureBaselineAsync` | `doctor.CaptureBaseline` | `Doctor::capture_baseline` |
| `compareBaseline` | `compare_baseline` | `Doctor.CompareBaselineAsync` | `doctor.CompareBaseline` | `Doctor::compare_baseline` |
| `buildGovernanceReport` | `build_governance_report` | `g.BuildGovernanceReport` | `g.BuildGovernanceReport` | `g.build_governance_report` |
| `createGovernanceCounter` | `GovernanceCounter` | `GovernanceCounter` | `gateway.NewGovernanceCounter` | `governance::GovernanceCounter` |
| `summarizeGovernanceReport` | `summarize_governance_report` | `Governance.Summary` | `gateway.SummarizeGovernanceReport` | `governance::summarize_governance_report` |
| `compareGovernanceReports` | `compare_governance_reports` | `Governance.Compare` | `gateway.CompareGovernanceReports` | `governance::compare_governance_reports` |
| `analyzeToolResult` | `analyze_tool_result` | `Efficiency.AnalyzeToolResult` | `gateway.AnalyzeToolResult` | `efficiency::analyze_tool_result` |
| `pickFields` | `pick_fields` | `Efficiency.PickFields` | `gateway.PickFields` | `efficiency::pick_fields` |
| `selectResponse` | `select_response` | `Efficiency.SelectResponse` | `gateway.SelectResponse` | `efficiency::select_response` |

## Publish a UCP catalog

Use the [native UCP guide](native-ucp.md) for version negotiation, merchant callbacks, persistent state, authorization and the distinction between catalog access and a live checkout. This is an experimental integration.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `UCP_VERSION` | `UCP_VERSION` | `UcpGateway.Version` | `gateway.UCPVersion` | `ucp::UCP_VERSION` |
| `UcpError` | `UcpError` | `UcpError` | `gateway.UCPError` | `ucp::UcpError` |
| `createUcpGateway` | `create_ucp_gateway` | `UcpGateway` | `gateway.NewUCPGateway` | `ucp::create_ucp_gateway` |
| `ucpCatalogPlatform` | `ucp_catalog_platform` | `UcpGateway.CatalogPlatform` | `gateway.UCPCatalogPlatform` | `ucp::ucp_catalog_platform` |

## Price a purchase and control retries

These APIs are experimental. Import them from the language's payments package. [Native payments](native-payments.md) explains money formats, a sandbox method, replayed receipts and reconciliation. Never convert a binary floating-point total to a charge. Use integer minor units and enforce the merchant's currency, precision and limits.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `moneyFormat` | `money_format` | `MoneyFormat` | `NewMoneyFormat` | `MoneyFormat::new` |
| `money` | `money` | `Money` | `NewMoney` | `Money::new` |
| `parseMoney` | `parse_money` | `Money.Parse` | `ParseMoney` | `Money::parse` |
| `formatMoney` | `format_money` | `Money.ToString` | `FormatMoney` | `Money Display` |
| `assertMoney` | `assert_money` | `Money.Read` | `AssertMoney` | `assert_money` |
| `addMoney` | `add_money` | `Money + Money` | `AddMoney` | `Money::checked_add` |
| `moneyToJSON` | `money_to_json` | `Money.ToTerms` | `MoneyToJSON` | `Money::to_terms` |
| `catalogPrice` | `catalog_price` | `CatalogPrice` | `CatalogPrice` | `CatalogPrice` |
| `termsFingerprint` | `terms_fingerprint` | `PaymentRules.TermsFingerprint` | `TermsFingerprint` | `terms_fingerprint` |
| `SPENDING_ACTIONS` | `SPENDING_ACTIONS` | `PaymentRules.SpendingActions` | `SpendingActions()` | `SPENDING_ACTIONS` |
| `paymentScope` | `payment_scope` | `PaymentRules.Scope` | `PaymentScope` | `payment_scope` |
| `actionsFromScopes` | `actions_from_scopes` | `PaymentRules.ActionsFromScopes` | `ActionsFromScopes` | `actions_from_scopes` |
| `requirePaymentScope` | `require_payment_scope` | `PaymentRules.Require` | `RequirePaymentScope` | `require_payment_scope` |
| `BudgetExceededError` | `BudgetExceededError` | `BudgetExceededException` | `BudgetExceededError` | `BudgetExceededError` |
| `SpendBudget` | `SpendBudget` | `SpendBudget` | `SpendBudget` | `SpendBudget` |
| `SandboxMethod` | `SandboxMethod` | `SandboxMethod` | `NewSandboxMethod` | `SandboxMethod::new` |
| `PaymentsEngine` | `PaymentsEngine` | `PaymentsEngine` | `NewPaymentsEngine` | `PaymentsEngine` |
| `PaymentsSurface` | `PaymentsSurface` | `PaymentsSurface` | `PaymentsSurface` | `PaymentsSurface` |
| `InvalidQuote` | `InvalidQuote` | `InvalidQuoteException` | `PriceError` | `PriceError` |
| `mountPayments` | `mount_payments` | `PaymentsSurface.Mount` | `MountPayments` | `PaymentsSurface::mount` |

## Connect ACP and AP2

The [checkout and consent guide](native-checkout.md) describes merchant-owned pricing, session state and mandate verification. The test merchant is a sandbox implementation. Install a real provider only after implementing fulfillment, consent and reconciliation.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `ACP_SNAPSHOT` | `ACP_SNAPSHOT` | `AcpSurface.Snapshot` | `ACPSnapshot` | `ACP_SNAPSHOT` |
| `ACP_SUPPORTED_VERSIONS` | `ACP_SUPPORTED_VERSIONS` | `AcpSurface.SupportedVersions` | `ACPSupportedVersions()` | `ACP_SUPPORTED_VERSIONS` |
| `AcpSurface` | `AcpSurface` | `AcpSurface` | `ACPSurface` | `AcpSurface` |
| `mountAcp` | `mount_acp` | `AcpSurface.Mount` | `MountACP` | `AcpSurface::mount` |
| `sandboxAcpMerchant` | `SandboxAcpMerchant` | `SandboxAcpMerchant` | `NewSandboxACPMerchant` | `SandboxAcpMerchant` |
| `AP2_HASH_ALG` | `AP2_HASH_ALG` | `Ap2Verifier.HashAlgorithm` | `AP2HashAlg` | `AP2_HASH_ALG` |
| `AP2_VERSIONS` | `AP2_VERSIONS` | `Ap2Verifier.MandateTypes` | `AP2Versions()` | `AP2_VERSIONS` |
| `Ap2Verifier` | `Ap2Verifier` | `Ap2Verifier` | `NewAP2Verifier` | `Ap2Verifier` |
| `Ap2Error` | `Ap2Error` | `Ap2Exception` | `AP2Error` | `Ap2Error` |
| `checkoutPayload` | `checkout_payload` | `Ap2Verifier.CheckoutPayload` | `CheckoutPayload` | `checkout_payload` |
| `readCheckoutTotal` | `read_checkout_total` | `Ap2Verifier.ReadCheckoutTotal` | `ReadCheckoutTotal` | `read_checkout_total` |

## Deliver an MPP resource

Read [paid resource delivery](native-mpp.md) before enabling the HTTP or MCP binding. A valid credential, a receipt and delivery of the purchased resource are separate events. Keep them distinct during retries.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `MPP_DRAFT` | `MPP_DRAFT` | `Mpp.Draft` | `MPPDraft` | `MPP_DRAFT` |
| `MPP_MCP_BINDING` | `MPP_MCP_BINDING` | `Mpp.McpBinding` | `MPPMCPBinding` | `MPP_MCP_BINDING` |
| `Mpp` | `Mpp` | `Mpp` | `NewMPP` | `Mpp` |
| `MppError` | `MppError` | `MppException` | `MPPError` | `MppError` |
| `SandboxMppMethod` | `SandboxMppMethod` | `SandboxMppMethod` | `NewSandboxMPPMethod` | `SandboxMppMethod` |
| `serializeChallenge` | `serialize_challenge` | `Mpp.SerializeChallenge` | `SerializeChallenge` | `serialize_challenge` |
| `parseChallenge` | `parse_challenge` | `Mpp.ParseChallenge` | `ParseChallenge` | `parse_challenge` |
| `encodeCredential` | `encode_credential` | `Mpp.EncodeCredential` | `EncodeCredential` | `encode_credential` |
| `decodeCredential` | `decode_credential` | `Mpp.DecodeCredential` | `DecodeCredential` | `decode_credential` |
| `encodeReceipt` | `encode_receipt` | `Mpp.EncodeReceipt` | `EncodeReceipt` | `encode_receipt` |
| `mountMpp` | `mount_mpp` | `MppResource.Mount` | `MountMPP` | `MppResource::mount` |

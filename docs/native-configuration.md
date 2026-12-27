# Gateway configuration across five SDKs

Compare the same gateway settings across two application runtimes. Keep
the address agents already know, the names they can call and what each
caller may do. On the documentation site, use **Compare** to choose any
pair of SDKs or leave all five columns visible. For a
first server, use [Choose your language](https://bdbrown4.github.io/agentgate/docs/languages/).
For the smaller JSON project used by the CLIs, use
[CLI and portable projects](native-cli.md).

## Where options go

| Host | Configure at startup | Attach application code |
| --- | --- | --- |
| [TypeScript](config-reference.md) | `createAgentGateway(options)` | Supply arrays in `mcp` or use a plugin. Mount the Fetch handler in the host. |
| [Python](native-python.md) | `AgentGateway(name=..., url=..., ...)` | Use decorators or plugins on the ASGI application. |
| [.NET](native-dotnet.md) | `new AgentGateway(new GatewayOptions(...))` | Call registration methods and map the gateway to ASP.NET Core. |
| [Go](native-go.md) | `gateway.New(gateway.Options{...})` | Check the constructor and registration errors before serving the handler. |
| [Rust](native-rust.md) | `AgentGateway::new(Options::site(name, url))?` | Set fields on `Options` first. Register routes and handlers on the gateway before handing the router to Axum. |

Rows below name the option on each host. A row marked **register** uses a
method on the gateway. A row marked **service** uses an object supplied by
the application. The public HTTP field names stay the same across hosts.
For example, an MCP request from a Python client still uses `inputSchema`
and `structuredContent`.

## Publish the correct address

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `site.name` | `name` | `Name` | `Name` | `name` |
| `site.url` | `url` | `Url` | `URL` | `url` |
| `site.description` | `description` | `Description` | `Description` | `description` |
| `basePath` | `base_path` | `BasePath` | `BasePath` | `base_path` |
| `surfaces` | `surfaces` | `Disabled` | `Disabled` | `disabled` |
| `mcp.serverInfo` | `server_info` | `ServerName`, `Version` | `ServerName`, `Version` | `server_name`, `version` |
| `mcp.maxSessions` | `max_sessions` | `MaxSessions` | `MaxSessions` | `mcp_session_limits.total` |
| `mcp.maxSessionsPerPrincipal` | `max_sessions_per_principal` | `MaxSessionsPerPrincipal` | `MaxSessionsPerPrincipal` | `mcp_session_limits.per_principal` |
| `mcp.instructions` | `instructions` | `Instructions` | `Instructions` | `instructions` |
| `mcp.allowedHosts` | `allowed_hosts` | `AllowedHosts` | `AllowedHosts` | `allowed_hosts` |
| `mcp.serverCardUrl` | `server_card_url` | `ServerCardUrl` | `ServerCardURL` | `server_card_url` |
| `mcp.protocolVersions` | `protocol_versions` | `ProtocolVersions` | `ProtocolVersions` | `extra_versions` |

Supply an origin such as `https://shop.example`. Use `/bakery` as the
separate prefix when deploying under that path. Leave it empty for an
origin-root deployment. A relative card override such as `cards/mcp.json`
resolves under the prefix. A leading slash moves it to the origin root.
If the application is mounted under a prefix, configure the edge to serve
the discovery files that clients request at the root. Verify the public
origin independently of the internal process address.

- **Selective publishing.** All four switches default to on. The keys are
  `llmsTxt`, `aiCatalog`, `mcp` and `a2a`. To disable A2A alone, give
  TypeScript `surfaces: { a2a: false }` or Python `surfaces={"a2a": False}`.
  In .NET, Go and Rust, put `"a2a"` in the disabled list. The opposite
  convention would turn the wrong routes off.
- **Server identity.** Give Python `server_info={"name": "bakery", "version": "1.0.0"}`.
  Use the same two properties in `mcp.serverInfo` or the separate fields
  shown above. Otherwise a gateway may advertise its own package version.
  Site name, MCP server name and protocol revision are separate choices.
- **Negotiation.** Leave the extra revisions empty unless the host supports
  the requested behavior. Configured additions precede the built-in list.
  Use [Trace a live quote](native-protocols.md) to compare stateless
  discovery and a client that negotiates a session.
- **Proxy routing.** Check the destination host and port received by the
  gateway. Add an expected proxy host explicitly if necessary. Browser
  origins have their own setting below.

The native public gateways and the TypeScript [Node adapter](../sdks/typescript/src/adapters/node.ts)
accept a request body of up to **1 MiB** by default. A larger body returns
HTTP 413 with `error: "payload_too_large"`. This is a byte limit, including
UTF-8 encoding and whitespace. Host frameworks,
reverse proxies and individual protocols can enforce smaller limits.
A TypeScript host using the Fetch interface directly controls how it
receives and limits the request body.

These limits belong to the host. Set the following fields on the native
gateway when you need to override its defaults.

| Setting | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| Host limits | `max_body_bytes`, `request_body_timeout`, `sync_workers` | `MaxBodyBytes` | `MaxBodyBytes` | `max_body_bytes` |

Python runs synchronous host callbacks in a bounded thread pool. Each
gateway allows 16 concurrent callbacks by default. Set `sync_workers`
to a positive integer that your database and downstream services can
support. When all slots are busy, a new callback fails immediately.
Cancelling an HTTP request leaves its worker occupied until the blocking
function exits. Set deadlines inside that function as well.

## Limit sessions and drain a process

Legacy MCP sessions belong to one process. Use sticky routing. The default
limits are 1,000 sessions per process and 100 per principal. Anonymous
sessions share a single allowance. Opening another session can retire
that caller’s least recently used idle session. A live stream or running
call keeps its slot. If there is no eligible slot, the client receives
`-32000` and no session ID. Reconnect with backoff.

| SDK | Process, then per-principal options | Shutdown step |
| --- | --- | --- |
| TypeScript | `mcp.maxSessions`, `mcp.maxSessionsPerPrincipal` | `gateway.mcpRuntime?.closeAll()` before `server.close()` |
| Python | `max_sessions`, `max_sessions_per_principal` | Call `gateway.mcp.close_all()` as draining begins. Await `gateway.aclose()` before releasing stores. |
| .NET | `MaxSessions`, `MaxSessionsPerPrincipal` | ASP.NET Core streams observe `IHostApplicationLifetime.ApplicationStopping`. Preserve the host lifetime service in a custom host. |
| Go | `MaxSessions`, `MaxSessionsPerPrincipal` | Register `server.RegisterOnShutdown(g.MCP.Shutdown)` before serving. |
| Rust | `mcp_session_limits.total`, `mcp_session_limits.per_principal` | Call `g.mcp.close_all()` in the graceful shutdown future. |

Set the upload deadline independently of tool runtime. Python’s
`request_body_timeout` takes seconds. The Node adapters use
`requestBodyTimeoutMs`. Both default to 30 seconds. A custom ASGI
server needs its own header deadline. In Go set both `ReadHeaderTimeout`
and `ReadTimeout` on your listener.

Forward cancellation to the actual work. A Python async tool can wait
on `ctx.canceled`. A Rust tool can observe the call’s cancellation token.
The gateway stops waiting immediately and gives a cooperative handler
roughly 250 ms for cleanup before cancelling its task. Use a `finally`
block or a Rust drop guard for cleanup that must run when interrupted.
Blocking calls and a payment already sent to a provider may still finish.

## Set the caller boundary

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `auth.required` | `required` | `Required` | `Required` | `required` |
| `auth.keys` | `keys` | `Keys` | `Keys` | `keys` |
| `auth.verify` | `verify` | `Verify` | `Verify` | `verify` |
| `auth.authenticators` | `authenticators` | `Authenticators` | `Authenticators` | `authenticators` |
| `auth.oauth` | `oauth` | `OAuth` | `OAuth` | `oauth` |
| `auth.audience` | `audience` | `Audience` | `Audience` | `audience` |
| `auth.authorizationServer` | `authorization_servers` | `AuthorizationServers` | `AuthorizationServers` | `authorization_servers` |
| `access.requireExplicitPolicy` | `require_explicit_policy` | `AllowImplicitPolicy` | `AllowImplicitPolicy` | `allow_implicit_policy` |
| `cors.origins` | `origins` | `Origins` | `Origins` | `origins` |
| `cors.allowPrivateNetwork` | `allow_private_network` | `AllowPrivateNetwork` | `AllowPrivateNetwork` | `allow_private_network` |
| `exposeErrors` | `expose_errors` | `ExposeErrors` | `ExposeErrors` | `expose_errors` |

The access setting has **opposite polarity** in .NET, Go and Rust.
The default in all five hosts requires an explicit policy for every tool.
Keep `requireExplicitPolicy` and `require_explicit_policy` true. Leave
`AllowImplicitPolicy` and `allow_implicit_policy` false. Give a public
quote a public declaration. Require `inventory:read` for a staff stock
lookup. Put the same scope on any resource or prompt that reveals that
information. Resources and prompts are visible to endpoint callers when
no scopes are configured.

Requiring credentials on the endpoint is a separate decision. To support
anonymous quotes, leave that requirement off. Supply an identity source
for staff and set scopes on the protected operations. If every caller
must sign in, set the requirement and configure the identity source at
startup. Use the [identity walkthrough](native-identity.md) to examine
the principal created for each request and [the OAuth exercise](native-oauth.md)
to test a user grant through refresh.

List trusted browser origins explicitly where needed. Private-network
access and exposing raw error details are both off by default. Inspect
the host logs for unexpected failures while leaving that client response
setting off.

## Register tools and shared services

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `mcp.tools` | `tool` (register) | `Tool` (register) | `Tool` (register) | `tool` (register) |
| `mcp.resources` | `resource` (register) | `Resource` (register) | `Resource` (register) | `resource` (register) |
| `mcp.prompts` | `prompt` (register) | `Prompt` (register) | `Prompt` (register) | `prompt` (register) |
| `mcp.jsonSchema` | `input_schema` | `GatewayTool.InputSchema` | `Tool.InputSchema` | `inputSchema` on the descriptor |
| `validator` | `validator` | `Validator` | `Validate` | `validator` |
| `hooks.beforeToolCall` | `before_tool_call` | `BeforeToolCall` | `Before` | `before` |
| `hooks.afterToolCall` | `after_tool_call` | `AfterToolCall` | `After` | `after` |
| `mcpAnalytics` | `mcp_analytics` | `McpAnalytics` | `MCPAnalytics` | `set_mcp_analytics` |
| `onEvent` | `on_event` | `OnEvent` | `OnEvent` | `on_event` |
| `rateLimit` | `rate_limit` | `RateLimit` | `RateLimit` | `quota` |
| `state` | `state` for federation, plus each service’s store | Supply each service’s store | Supply each service’s store | Supply each service’s store |
| `approvals` | `approvals` | `Approvals` | `Approvals` | `approvals` |
| `payments` | `mount_payments` (service) | `PaymentsSurface.Mount` (service) | `MountPayments` (service) | `PaymentsSurface::mount` (service) |

For application-owned monitoring, [enable MCP connection analytics](mcp-analytics.md) on the gateway. In Rust, call `set_mcp_analytics` before building the router. In .NET, use the `McpAnalytics` initializer on `GatewayOptions`. The hook runs independently of the audit callback.

The TypeScript `jsonSchema` callback translates JavaScript Standard Schema
definitions. A native host supplies the public JSON Schema directly and can
use a local parser for domain objects. These are different extension points.
Check [the parser, approval and hook order](native-tools.md) before moving
normalization into a callback. Use [named registrations](native-plugins.md)
to group tools from the same owner.

**Decide which workers have to agree.** Rate limiting is opt-in. A quota,
an approval gate, an OAuth server, an A2A task store and a payment journal
each need their intended storage explicitly. In TypeScript, `state` feeds
the gateway approval gate. In Python, a gateway `state` argument can back
federation bindings. In the native SDKs pass the approval store to the
approval service itself. Setting a gateway field alone does not replicate
every service or move open MCP sessions between workers.

Use a disposable store for the [recovery exercise](native-operations.md).
Review the [coordinated upgrade](migration.md#upgrading-shared-approval-workers)
for an existing approval store. Payment services are experimental and
unmounted by default. Start with the [sandbox receipt](native-payments.md)
before connecting an application provider.

## Describe the site and load browser tools

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `aiCatalog.specVersion` | `ai_catalog["specVersion"]` | `CatalogVersion` | `CatalogVersion` | `catalog_version` |
| `aiCatalog.entries` | `ai_catalog["entries"]` | `CatalogEntries` | `CatalogEntries` | `catalog_entries` |
| `guides.agents` | `guides["agents"]` | `Guides.Agents` | `Guides.Agents` | `guides.agents` |
| `guides.agentsMarkdown` | `guides["agentsMarkdown"]` | `Guides.AgentsMarkdown` | `Guides.AgentsMarkdown` | `guides.agents_markdown` |
| `guides.llmsTxt` | `guides["llmsTxt"]` | `Guides.LlmsTxt` | `Guides.LLMSTxt` | `guides.llms_txt` |
| `guides.facts` | `guides["facts"]` | `Guides.Facts` | `Guides.Facts` | `guides.facts` |
| `guides.tokens` | `guides["tokens"]` | `Guides.Tokens`, `Guides.CountTokens` | `Guides.Tokens`, `Guides.CountTokens` | `guides.tokens`, `guides.count_tokens` |
| `webMcp.credentials` | `web_mcp["credentials"]` | `WebMcp.Credentials` | `WebMCP.Credentials` | `web_mcp["credentials"]` |
| `webMcp.result` | `web_mcp["result"]` | `WebMcp.Result` | `WebMCP.Result` | `web_mcp["result"]` |

The default catalog revision is `0.9`. Extra entries are published data.
Include only URLs and descriptions intended for anonymous readers. The
`llmsTxt` surface switch controls whether the file exists. The guide
switch controls whether that file uses the richer format. Enable the
agents HTML and Markdown guides separately. Put public instructions in the
facts list. Use a title-to-body dictionary for .NET and title/body pairs
for Rust. The token counter receives Markdown, so run it locally when
the document should stay in the application.

By default the browser script uses `same-origin` credentials and returns
the raw MCP result. For an anonymous client that needs typed output, set
credentials to `omit` and result to `structured`. Verify that its handlers
return `structuredContent`. A display-only text result cannot satisfy that
contract. See [discovery and Markdown](native-discovery.md) and
[the page-local extension](native-protocols.md#let-the-browser-add-one-local-tool).

## Handle A2A messages

In Python pass a dictionary to `a2a`. In .NET and Go supply `A2A`. In
Rust configure `a2a`. Each row maps a field inside that object.

| TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| `a2a.provider` | `provider` | `Provider` | `Provider` | `provider` |
| `a2a.documentationUrl` | `documentation_url` | `DocumentationUrl` | `DocumentationURL` | `documentation_url` |
| `a2a.public` | `public` | `Public` | `Public` | `public` |
| `a2a.skills` | `skills` | `Skills` | `Skills` | `skills` |
| `a2a.scopes` | `scopes` | `Scopes` | `Scopes` | `scopes` |
| `a2a.onMessage` | `on_message` | `OnMessage` | `OnMessage` | `on_message` |
| `a2a.onGetTask` | `on_get_task` | `OnGetTask` | `OnGetTask` | `on_get_task` |
| `a2a.onCancelTask` | `on_cancel_task` | `OnCancelTask` | `OnCancelTask` | `on_cancel_task` |
| `a2a.store` | `store` | `Store` | `Store` | `store` |
| `a2a.taskOwner` | `task_owner` | `TaskOwner` | `TaskOwner` | `task_owner` |

The `public` field lets the card describe anonymous access when the
endpoint allows it. Configure access through the identity and scope
settings. A skill description helps another application decide what to
ask. The handler supplies the reply. Select the response parts for the
client's [accepted formats](a2a-reply.md). Native hosts can use their
runtime’s streaming interface for incremental updates.

For private tasks, authenticate the caller before starting work. Derive
ownership from an immutable principal identifier. Use the same owner
mapping on the worker that reads or cancels the task. Check ownership in
custom task callbacks too. Consult the [task handoff exercise](../connect/tasks-conformance.py)
for examples with different workers on the same store.

## Verify the move

The [configuration check](../connect/check-sdk-reference.mjs) reads the
TypeScript declarations and checks the first column above. The
[host check](../connect/guide_options.py) checks constructor keywords in
Python and compiles field paths against .NET, Go and Rust. Dynamic JSON
keys and the behavior of callbacks need separate request tests.

1. Before moving traffic, make a local copy of the old gateway configuration
   with test keys and read-only fixtures. Record the anonymous and scoped
   contracts separately using [Doctor baselines](native-doctor.md#capture-and-compare-a-contract).
2. Compare each profile with the same role on the new host. Run the
   [governance comparison](release-review.md) as well. A tool can retain
   the same input schema while its approval rule changes.
3. With a test client, call one public and one protected operation.
   Check both the structured value and the permissions. Repeat without
   credentials, verify the missing-tool response and inspect the guide
   and script for unintended disclosures.
4. Check browser registration in a supported environment and exercise
   one task across two workers if you use a shared task store. Doctor
   checks discovery and connection by default. A working tool listing
   alone cannot confirm application behavior.
5. For shared reads, [compare the result and observed state](contract-testing.md)
   over MCP, WebMCP and A2A. For writes, [test a lost reply](transactions.md)
   across old and new routes before allowing both to serve traffic.

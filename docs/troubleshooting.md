# Troubleshooting

Start with the failing request. Record the SDK version, transport, path,
HTTP status and protocol error code. Omit credentials and customer data.

The configuration names below use TypeScript. For Python, .NET, Go and
Rust, find [the equivalent settings](native-configuration.md), check
[the gateway on the wire](native-protocols.md) or run the
[Doctor for your language](native-doctor.md).

## `agentgate check` reports problems

The TypeScript CLI exits 1 when the config cannot load or a required setting is missing.

- `site.url is missing or the placeholder https://example.com` - set your real
  public URL. Agents resolve every link in your documents against it.
- `site.name is still the placeholder` - name the business.
- `Set AGENT_API_KEY` means guided setup generated a protected starter.
  Set the environment variable before loading the config.
- `no MCP tools are registered` means the config needs a tool in `mcp.tools`.

Warnings about v2 compatibility alone exit 0. Review every tool named in a
warning, declare its policy and remove `access.requireExplicitPolicy: false`.
Run the check again with the default policy.

## The gateway refuses to start (`ConfigurationError`)

Since 3.0 the TypeScript gateway rejects a tool with no [access policy](permissions.md#tool-policy)
by default. For the named tool, declare the scopes a caller needs, such as
`scopes: ['orders:read']`. Choose `public: true` for a tool everyone can use.
Check imported tools and plugin registrations too.

If the message says no identity source is configured, add `auth.keys`,
`auth.oauth`, `auth.verify` or `auth.authenticators`. A scoped tool still
requires an identity source when `auth.required` is false.

## An agent gets 401

With `auth.required: true`, send a valid credential on protocol calls.
Use `Authorization: Bearer <token>` or `X-Api-Key: <key>`. With OAuth,
inspect `WWW-Authenticate` for the protected resource metadata URL.

If discovery itself fails, check which card the client fetched. For a
TypeScript gateway with `basePath: '/agent'`, the default discovery
surfaces and no proxy rewrites, compare these GET requests.

| Path | No credential | Rejected bearer token |
| --- | --- | --- |
| `/agent/.well-known/ai-catalog.json` | 200 | 200 |
| `/agent/mcp/server-card` | 200 | 200 |
| `/agent/.well-known/mcp/server-card.json` | 200 | 200 |
| `/agent/.well-known/mcp-server-card.json` | 200 | 401 |
| `/.well-known/ai-catalog.json` | 404 | 404 |

The slash path serves the public connection card. The hyphenated path
serves the caller's tool card. Remove an expired credential to inspect the
anonymous view, or renew it to check the signed-in view. Keep the tool
card out of shared caches. See [which documents a host can serve anonymously](public-documents.md).

## The MCP endpoint returns HTTP 403

Check the request’s Host and Origin against the [MCP transport settings](permissions.md#mcp-requests-from-browsers-and-proxies).
The gateway can reject a request before it reaches a tool. If a reverse proxy
handles the request, check its routing and forwarding rules too.

## A tool is missing or a call returns “Unknown tool”

Check the registered name, then run `tools/list` with the same credentials.
Compare the caller’s granted scopes with the [tool policy](permissions.md#tool-policy)
on the server. A hidden tool and an unregistered tool both return JSON-RPC
error `-32602` with `Unknown tool: <name>`. The error omits the required scopes.

## 429 Too Many Requests

Check `Retry-After` and `X-RateLimit-*`. Static keys and verified
principals have individual quotas. Anonymous requests and failed
credentials use separate address quotas. Without a trusted address,
anonymous callers share one fallback quota and failed credentials
share another. Concurrent verification also has a limit.

Behind a reverse proxy, set `rateLimit.trustProxy` only if the proxy
controls the forwarding headers and callers cannot bypass it. See
[rate limit settings](config-reference.md#ratelimit) and
[limits by language](native-identity.md).

## The MCP client connects but sees no tools

If `tools/list` succeeds with an empty list, compare the caller's
permissions with the registered tools. Repeat the request under the same
identity as the client. Check whether a local allowlist also filters the
results. If `/mcp` itself returns 404, check the route prefix and whether
the MCP surface is enabled.

## Doctor passes but no one seems to call my tools

A website check can find the endpoint and list its tools. A client may
still require manual configuration or approval. [Compare a direct connection
with a homepage-only run](https://bdbrown4.github.io/agentgate/docs/discovery/#check-what-a-client-actually-does)
using the same task in fresh sessions.

Check [MCP operation counts](mcp-analytics.md) for `tools/list` and
`tools/call` separately. Exclude known probes and tests. A successful
listing can be empty, and a successful call can report that an item is
unavailable. Check your own business records for completed orders.

## The quote is correct but a read-only test fails

Read the [failure stage](contract-testing.md#read-a-failure). A
`webmcp/state` failure means the observer detected a change around the
browser call. Compare the before and after records in your isolated fixture.
Include stock holds and payment attempts, and keep unrelated request
counters outside the snapshot. The runner stops on a mismatch and cannot
undo a write.

## A checkout is still running after a timeout

Check the original [transaction claim](transactions.md#decide-which-requests-are-the-same).
Verify current permission and the approved terms, then look up the stored
route and provider key. If the evidence is inconclusive, keep `running`
or `unknown` and queue reconciliation. Changing the purchase ID or
clearing the claim can admit a duplicate payment.

## `404` on a path that should exist

Check the public URL and route prefix together. With `basePath: '/agent'`,
the gateway serves `/agent/mcp`, `/agent/a2a` and the catalog and cards
under `/agent/.well-known/`. If a client starts at the domain root, the host
must [serve or rewrite the discovery paths](https://bdbrown4.github.io/agentgate/docs/discovery/#help-clients-starting-with-a-domain).
Keep the advertised MCP endpoint at the mounted path. Use Doctor with
`--domain-root` to check what a client finds there.

## A2A client says the protocol version is unsupported

Fetch `/.well-known/agent-card.json` under the gateway prefix. Send
`A2A-Version: 1.0` to read `supportedInterfaces` and use the 1.0 message
format. Omit the header for the 0.3.0 card and message format. The legacy
`/.well-known/agent.json` alias always serves the 0.3.0 card. Check that
the client uses the same version for discovery and execution and that
any cache respects `Vary: A2A-Version`. See [tested A2A versions](compatibility.md).

## Tool calls hang

Set `timeoutMs` on the tool. In TypeScript, pass the handler's `signal`
to downstream calls that support cancellation. A deadline cannot stop
an operation that ignores it. Check the proxy's idle timeout for
Streamable HTTP. See [hooks and cancellation in each SDK](native-tools.md#hooks-cancellation-and-errors).

## Errors say "internal error" with no detail

Keep `exposeErrors: false` in production. For unexpected exceptions, check
your server logs in a private environment. The TypeScript `onEvent` audit
hook reports metadata and outcome. It omits the exception text. Review
any error messages your own handlers deliberately return to callers.

## Approvals never arrive

- Check whether the tool requires approval through `requiresApproval`
  or the approval service's `require` rule.
- Verify that `onRequest` or a notification channel delivers the private
  review link to the intended human. Check the expiry time. The default
  `ttlMs` is five minutes.
- Check the store and reviewer identity. If the store is unavailable,
  protected calls fail closed. After approval the caller still has to
  [retry the same request](approver-integration.md).

## The approval page answers 401

Sign in with a session recognized by `authenticateApprover`. An agent's
credential alone does not establish the reviewer's identity.

## WebMCP does nothing in the browser

- A static page can load `<script defer src="/webmcp.js"></script>`.
  When using [`loadWebMcp`](storefront.md#load-browser-tools), first check
  for a [supported registration API](https://bdbrown4.github.io/agentgate/docs/webmcp/#how-the-loader-chooses-a-browser-api).
  Without one the loader skips the script request.
- Check the page’s tool allowlist and the caller’s permissions. For a
  cross-origin page, check `cors.origins` on the gateway.
- Inspect a declarative form’s `toolname` and fields in the rendered page.
  The form can be available without a JavaScript `registerTool` call.

## State disappears after a restart

`MemoryStore` is process-local. Check the store assigned to each feature
in the [state inventory](multi-instance.md#state-inventory). In particular,
configure OAuth and shared A2A tasks explicitly. MCP snapshots reset when
the worker restarts. For durable totals, export callback increments to your
own monitoring system.

## `TypeError: ... does not provide an export named ...`

Check the installed version, module format and
[public entry points](language-reference.md#typescript-entry-points).
TypeScript exports
`createMcpAnalytics` from `@bdbrown4/agentgate/traffic`, the two contract
runners from `@bdbrown4/agentgate/testing` and `TransactionJournal` from
`@bdbrown4/agentgate/transactions`.

## Still stuck?

Reduce the failure to one request with synthetic input. In TypeScript,
`gateway.handle(new Request(...))` runs in process. For any SDK, follow
[the local test instructions](../CONTRIBUTING.md#check-a-change-locally)
and share the expected and observed behavior. Report sensitive issues
through the [private security process](../SECURITY.md).

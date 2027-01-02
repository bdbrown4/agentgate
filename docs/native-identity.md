# Identity, limits and human decisions

A price quote is public. Stock levels belong to staff. Holding a loaf changes inventory, so it needs an identified shopper, a human decision and a way to reconcile a retry. These are three different decisions. A valid token alone cannot answer all of them.

This guide covers the embedded Python, .NET, Go and Rust gateways. They authenticate requests in the application process. The [TypeScript authentication guide](https://bdbrown4.github.io/agentgate/docs/authentication/) covers the npm API. All examples below use reserved example domains. Replace them with values your identity provider issues.

## Choose where identity comes from

| Your starting point | Configure | What changes on a request |
| --- | --- | --- |
| A small set of service keys | Static keys with explicit scopes | The SDK checks the key locally. Rotation to a new key changes the principal. |
| A provider issuing signed access tokens | JWT verifier, exact issuer, expected audience, public JWKS | The SDK verifies the signature locally and periodically refreshes public keys. |
| A provider issuing opaque tokens | Introspection endpoint, client ID and client secret | The gateway sends the bearer token to that provider on each verification. |
| Your application already verifies identity | Host verification callback | Return a stable principal with ID, display name and scopes. Return no identity on failure. |
| A user needs to authorize a client | The [built-in authorization server](native-oauth.md) or an external provider | The client receives a token after consent and code exchange. |

Accept a bearer token in `Authorization` or supply a static key in `X-Api-Key`. Keep credentials out of URLs, public cards, WebMCP definitions and logs. Configure credentials and routes before starting the server. Give each gateway one long-lived verifier per issuer. Constructing a verifier inside a request handler loses the key cache and the protection against duplicate fetches.

A gateway with required authentication rejects a missing credential on protected routes. The MCP tool card still has an anonymous view for discovery. An invalid credential sent to that card gets a 401. Public listings omit scoped tools, resources and prompts. Do not give an agent permission based on its chosen display name, a tool description or an MCP annotation.

## Verify signed access tokens

This example accepts tokens from `https://id.example` for `https://shop.example/mcp`. Both strings must match the provider's claims. A trailing slash changes the issuer. The URL of the public keys is host configuration. A token cannot choose a different key endpoint.

### Python

```python
from agentgate_connect import AgentGateway, JwtAuthenticator, RateLimiter

verify = JwtAuthenticator(
    issuer="https://id.example",
    audience="https://shop.example/mcp",
    jwks_uri="https://id.example/keys",
    algorithms=["RS256", "ES256"],
)
app = AgentGateway(
    name="Bakery", url="https://shop.example",
    authenticators=[verify], required=True,
    rate_limit=RateLimiter(max_requests=60, window_ms=60_000),
)
```

Use `await verify.verify(token)` for an explicit token. A successful result is a `Principal`. A rejected token returns `None`. The verifier is asynchronous. Keep it with the ASGI application on its event loop.

### .NET

```csharp
using AgentGate.Connect;

var verify = new JwtAuthenticator(new JwtOptions(
    Issuer: "https://id.example",
    Audience: ["https://shop.example/mcp"],
    JwksUri: "https://id.example/keys",
    Algorithms: ["RS256", "ES256"]));
var gateway = new AgentGateway(new GatewayOptions(
    "Bakery", "https://shop.example",
    Authenticators: [verify.AuthenticateAsync], Required: true,
    RateLimit: new AgentGate.Connect.RateLimiter(max: 60)));
```

Use `await verify.VerifyAsync(token, cancellationToken)` outside the request delegate. `AuthenticateAsync` reads the request headers and observes request cancellation. A supplied `HttpClient` is trusted application code. Configure it to refuse redirects, cookies and ambient credentials.

### Go

```go
package example

import (
    "time"

    "github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func Bakery() (*gateway.Gateway, error) {
    verify, err := gateway.NewJWTAuthenticator(gateway.JWTOptions{
        Issuer: "https://id.example", Audience: []string{"https://shop.example/mcp"},
        JWKSURI: "https://id.example/keys", Algorithms: []string{"RS256", "ES256"},
    })
    if err != nil {
        return nil, err
    }
    limit, err := gateway.NewRateLimiter(gateway.RateLimitOptions{Max: 60, Window: time.Minute})
    if err != nil {
        return nil, err
    }
    return gateway.New(gateway.Options{
        Name: "Bakery", URL: "https://shop.example",
        Authenticators: []gateway.Authenticator{verify}, Required: true, RateLimit: limit,
    })
}
```

The result implements `http.Handler`. For a single check, call `verify(request)`. Inspect both the error and the returned principal. Only a successful, non-nil principal grants identity.

### Rust

```rust
use agentgate_connect::gateway::{
    AgentGateway, GatewayResult, Options, RateLimiter,
    auth::{ClaimsOptions, JwtAuthenticator, JwtOptions},
};
use std::{sync::Arc, time::Duration};

fn bakery() -> GatewayResult<AgentGateway> {
    let verify = JwtAuthenticator::new(JwtOptions {
        issuer: "https://id.example".into(),
        claims: ClaimsOptions {
            audience: vec!["https://shop.example/mcp".into()],
            ..Default::default()
        },
        jwks_uri: Some("https://id.example/keys".into()),
        algorithms: vec!["RS256".into(), "ES256".into()],
        ..Default::default()
    })?;
    AgentGateway::new(Options {
        authenticators: vec![verify.into_authenticator()],
        required: true,
        quota: Some(Arc::new(RateLimiter::new(60, Duration::from_secs(60))?)),
        ..Options::site("Bakery", "https://shop.example")
    })
}
```

Use `verify.verify(token).await` for a standalone check. `into_authenticator()` moves the verifier into a callable that the gateway can share across requests. Serve the router with Axum's `into_make_service_with_connect_info::<std::net::SocketAddr>()` when the peer address should count toward quotas.

## Decide what a token permits

The default asymmetric algorithm set is `RS256`, `RS384`, `RS512`, `PS256`, `PS384`, `PS512`, `ES256`, `ES384`, `ES512` and `EdDSA` with Ed25519. Narrow this list to the algorithms your issuer uses. A JWT must carry an exact issuer, a nonempty subject, a valid expiry and an accepted audience. An array of audiences must contain an accepted value. The explicit any-audience option removes that last check. Keep it off when a provider issues tokens for more than one service.

| Setting | Default | What to consider |
| --- | --- | --- |
| Clock tolerance | 0 seconds | Fix clock synchronization before increasing this value. |
| JWKS cache | 10 minutes | Inline keys skip the network entirely. Replace them through deployment. |
| Unknown key refresh | At most once per 30 seconds per verifier | A new key ID can trigger one early refresh. Concurrent misses share a fetch. |
| JWKS timeout | 5 seconds | Covers the response body as well as headers. |
| JWKS size | 1 MiB | The limit applies while reading a response without a length header too. |
| Failure recovery | 1 to 5 seconds of backoff | A fresh cached key can still verify a known identity. A failed refresh never extends its lifetime. |

The principal ID for a verified JWT is `jwt:<issuer>#<subject>`. Scopes come from the first populated claim among `scope`, `scp`, `roles` and `permissions`. The SDK accepts a space- or comma-separated string or an array of strings. Set the scopes claim explicitly when provider roles should never become gateway permissions. A custom name claim affects display only.

### Opaque tokens

Use the introspection authenticator in the same slot as the JWT verifier. Supply a fixed HTTPS endpoint, client ID, secret and audience. Loopback HTTP is available for local fixtures. The SDK form-encodes the client ID and secret before building the HTTP Basic credential. Each introspection POST contains `token` and `token_type_hint=access_token`. A successful response must carry `active: true` and an accepted audience.

| Runtime | Constructor | Supply to the gateway |
| --- | --- | --- |
| Python | `IntrospectionAuthenticator(endpoint=..., client_id=..., client_secret=..., audience=...)` | The instance in `authenticators` |
| .NET | `new IntrospectionAuthenticator(new IntrospectionOptions(endpoint, id, secret, Audience: [audience]))` | Its `AuthenticateAsync` method |
| Go | `gateway.NewIntrospectionAuthenticator(gateway.IntrospectionOptions{...})` | The returned `gateway.Authenticator` |
| Rust | `IntrospectionAuthenticator::new(IntrospectionOptions { ... })?` | Its `into_authenticator()` result |

A user token must return a stable, unique `sub` or `username`. The verifier selects `sub` first and uses `username` only when the subject is absent. A response with neither is a **client identity** if it supplies `client_id`. Returning only a shared application ID for user tokens would put all those users under one owner. Reject that setup before serving private data.

The stored IDs use `introspect-user:<authority>:<sub>`, `introspect-username:<authority>:<username>` or `introspect-client:<authority>:<client_id>`. The authority is a digest of the exact endpoint string or a configured, stable namespace. Use a distinct namespace per issuer. All workers in the same deployment must agree on it. [Plan the identity cutover](migration.md#identity-and-access) before upgrading a shared deployment.

Only send credentials intended for this provider. A provider outage can return 503. Invalid credentials still fail authentication. A display name claim has no effect on ownership.

For the underlying standards see [JWT Best Current Practices](https://www.rfc-editor.org/rfc/rfc8725.html) and [OAuth token introspection](https://www.rfc-editor.org/rfc/rfc7662.html).

## Reuse the caller on a host route

Suppose an existing account page shows a **Reserve** button. Its display rule should agree with the tool list that an assistant sees. Use the same gateway instance, the real incoming request and the registered tool name. Keep the decision inside the application.

| Runtime | Authenticate the HTTP request | Check the scope rule for `reserve` | On failed authentication |
| --- | --- | --- | --- |
| TypeScript | `await g.requireAuth(request)` | `g.decideToolCall(p, tool)` with the registered tool | Return `result.response` when present. Otherwise use `result.principal`. |
| Python | `await g.require_auth(request)` | `g.decide_tool_call(p, "reserve")` | Return a Starlette `Response` immediately. A successful result is a `Principal`. |
| .NET | `await g.RequireAuthAsync(context)` | `g.DecideToolCall(p, "reserve")` | A null result means the challenge has been written. End the request. |
| Go | `g.RequireAuth(w, r)` | `g.DecideToolCall(*p, "reserve")` | A nil principal means the challenge has been written. Return from the handler. |
| Rust | `g.require_auth(request).await` | `g.decide_tool_call(&p, "reserve")` | Propagate the error response. The input is an `Arc<HttpRequest>`. |

1. Prefer a bearer credential over `X-Api-Key`. A bad bearer plus a valid API key still fails. A request without credentials can have an anonymous principal only if the gateway permits it.
2. Find the tool. In TypeScript, use `g.registry.tools.get("reserve")` and handle a missing entry before calling `decideToolCall`. Native gateways return a missing decision (`None`, `null` or Go's second return value `false`). Unknown names grant nothing.
3. Check the decision. A key with just `read` misses a tool requiring both `read` and `edit`. The host receives `missing_scopes` and the list of required scopes. A public MCP call to that hidden tool has the same error as an unknown name. Never forward the host diagnostic to the caller.
4. Check the specific business object. A scope rule cannot decide whether an order belongs to this principal. Keep tenant, ownership and approval checks on the actual read or write. The host route also owns its request size limits, origin checks, quotas and audit events.

To build a menu, use the caller's visible tools. Python, .NET, Go and Rust accept the collection `"tools"` followed by the principal in `visible` or `Visible`. For a single resource or prompt, call `can_read` or `CanRead` with the principal, `"resources"` and a URI, or `"prompts"` and a name. The [host-route contract](../connect/host-conformance.py) compares those decisions with real `tools/list` requests. It includes two callers with the same display name and different access.

## Pick the correct quota

Quotas are opt-in. The built-in limiter defaults to 120 requests per 60 seconds when constructed without overrides. A local window begins with its first request. A shared store uses fixed boundaries based on Unix time, so two workers agree about the window. A burst across a boundary can consume the end of one window and the beginning of the next.

| Incoming request | Bucket |
| --- | --- |
| Known static key | Short digest of the key |
| Verified identity on a protected route | Digest of the principal ID, stable across token renewal |
| Rejected bearer or API key on a protected route | Failure bucket for the client address |
| Anonymous traffic | Peer address or `unattributed` if the adapter has none |
| Unauthenticated public route with an unrecognized token | Address, without contacting the identity provider |
| CORS preflight | No charge |

An exhausted bucket returns 429, `Retry-After` in seconds and `retryAfterMs` in JSON. Read `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` to schedule the next request. Reset is a Unix timestamp in seconds.

Shared quota checks have a 500 ms budget. A store error or timeout
activates the worker's local cap, even if the database is still online.
With several workers this can admit more requests than the shared limit.
See [how to check the reset times](multi-instance.md#retention-and-availability)
and enforce a separate ingress limit if the total must never be exceeded.

The work limit bounds simultaneous credential verifications per address to the lesser of the configured maximum and 64. An unattributed connection has a separate ceiling of 64. **A sequential stream of invalid credentials can still reach a remote verifier.** If introspection costs money or has a hard upstream quota, enforce an additional request budget at the network edge. An anonymous caller exhausting a shared address bucket cannot take away a verified user's principal quota.

A single MCP batch consumes one unit per entry before any handler runs. The gateway rejects a batch that exceeds the remaining allowance. `GET /health` bypasses the shared quota check so store latency does not block liveness probes.

Leave proxy trust disabled unless the nearest proxy appends the observed address. When enabled, the rightmost nonempty `X-Forwarded-For` value wins, followed by `X-Real-IP` and the peer address. An empty address collapses anonymous traffic into one shared bucket. The ASGI server can rewrite the peer address before the SDK sees it. In the Uvicorn example, `proxy_headers=False` preserves the socket peer. Use `--no-proxy-headers` with the command-line server. If you choose to have Uvicorn interpret forwarding headers, restrict its trusted addresses to your actual proxies and avoid applying a second forwarding policy in the gateway.

## Require a human decision

An approval request is a record of proposed arguments. It holds no inventory by itself. Keep the inventory change in the handler and make that handler idempotent. A human granting permission and a downstream system completing the operation are separate events.

1. Configure an approval gate and select the operation by name, predicate or per-tool requirement. Require a stable authenticated identity for a sensitive action.
2. Supply a reviewer callback that checks the signed-in human session. The callback returns a principal for the reviewer. Never populate this identity from a caller-chosen header. The test harness uses a synthetic header only inside its isolated transports.
3. Enable requester separation for a two-person workflow. A scoped request requires a matching tenant. The `approvals:admin` scope intentionally overrides both restrictions. Reserve it for an audited administrative account.
4. Set the same CSRF secret and a shared state store on every worker. A per-process random secret is safe for a single process. With separate secrets, a form rendered by one worker fails on another. Rotating the secret invalidates outstanding forms.
5. Return the review URL to the user. A modern MCP client with elicitation support can receive `resultType: input_required` and a single-use `requestState`. An answer in the client cannot grant approval. The reviewer must decide on the authenticated page.
6. Retry the same tool with the same identity, tenant and arguments. A granted record can be consumed once. If the reviewed terms refer to a versioned object, use the direct gate API with its immutable revision. A changed revision supersedes the prior request.
7. Reconcile the business effect through the [operation journal](operations.md). A lost HTTP response does not tell you whether an external write succeeded.

| Option | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| Mount | `approvals=ApprovalGate(store, ...)` | `Approvals: new ApprovalGate(store, options)` | `Approvals: gate` from `NewApprovalGate` | `approvals: Some(Arc::new(gate))` |
| Verify reviewer | `authenticate_approver` | `AuthenticateApprover` | `AuthenticateApprover` | `authenticate_approver` |
| Separate people | `separate_requester` | `SeparateRequester` | `SeparateRequester` | `separate_requester` |
| Shared form secret | `csrf_secret` | `CsrfSecret` | `CSRFSecret` | `csrf_secret` |
| Ask directly | `await gate.check(...)` | `await gate.CheckAsync(...)` | `gate.Check(ctx, ...)` | `gate.check(...).await` |
| Decide or revoke | `decide`, `revoke` | `DecideAsync`, `RevokeAsync` | `Decide`, `Revoke` | `decide`, `revoke` |

Defaults are a five-minute lifetime, ten pending requests per principal and `/approvals/<id>` under the configured base path. A missing reviewer callback leaves HTTP decisions disabled unless anonymous decisions were explicitly allowed. Treat a review URL as sensitive. Without a reviewer callback someone who has that link can see the proposed arguments. Never include card data, passwords or access tokens in the argument list.

Each pending request has its own deadline. For a limit of one, suppose Alice opens A, withdraws it and opens B just before A would have expired. When A’s original deadline passes, B still occupies the slot. A second request for B returns its existing review link. A different operation must wait for a decision, withdrawal or B’s expiry. Another requester has a separate limit.

An atomic update records the pending IDs and deadlines for one principal. A withdrawal removes its own ID. The storage TTL cleans up after the last deadline. For installations upgrading from numeric pending counts, read the [worker upgrade sequence](migration.md#upgrading-shared-approval-workers) before deploying.

The direct decision API is for trusted host code. It does not authenticate an HTTP caller. If your application owns the UI, enforce the same reviewer identity, tenant, requester and CSRF rules before recording a decision. Use the independent-decision option when consuming a grant to require a named reviewer distinct from the requester.

## Reproduce the checks

The [identity suite](../connect/auth-conformance.py) generates ephemeral keys and runs a loopback provider. The [quota suite](../connect/rate-conformance.py) checks shared counters, credential renewal and concurrency. The [approval suite](../connect/approval-conformance.py) swaps workers between showing a form, deciding it and retrying the call. The [workflows](../.github/workflows/connect.yml) install the packages first and exercise separate processes. External database checks use disposable loopback services.

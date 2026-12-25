# OAuth in the native gateways

Give a public client permission to read a sample stock level. The client registers, obtains consent, exchanges a code using PKCE, lists the protected tool, rotates the refresh token and calls the tool with the new access token. Everything in this exercise runs on your computer. No remote identity provider, public callback, payment or browser account is involved.

Use [external identity verification](native-identity.md) when an existing authorization server already handles sign-in and consent. Use the built-in issuer when the application can authenticate a human, own the consent screen and maintain the resulting grants. Review the [shared OAuth state and upgrade guide](oauth-state.md) before running several workers.

## Prepare a disposable exercise

Start with [Python](native-python.md), [.NET](native-dotnet.md), [Go](native-go.md) or [Rust](native-rust.md). Keep the project and its dependencies, replace the server code with the corresponding block below, then use the same launch command. Run one server at a time. The listener binds to `127.0.0.1` on port `8011` by default.

Set a fresh, disposable key **before** launching. Run the server and the client from the same shell environment, for example by launching the compiled server as a background job in that shell. In the test the key represents a local operator who can approve `stock:read`. It also authorizes direct access to tools with that scope. Keep the key on loopback and dispose of it when the exercise ends.

```sh
export PORT=8011
export AGENTGATE_DEMO_KEY="local-$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
```

Use the following commands in PowerShell.

```powershell
$env:PORT = "8011"
$env:AGENTGATE_DEMO_KEY = "local-" + (python -c "import secrets; print(secrets.token_urlsafe(32))")
```

**Keep the exercise isolated.** These examples use memory, allow public client registration on loopback and use a static key at the authorization endpoint for a reproducible, non-interactive test. For a real browser flow, implement the human consent and refresh checks below. Use a separate issuer, fresh keys, HTTPS and persistent storage.

## Python

The `OAuthServer` instance belongs to one gateway. `required=True` challenges an anonymous protocol request. The scoped tool additionally checks for `stock:read`. Turning off the access log here keeps the query for the authorization request out of console output.

```python
import os
import uvicorn
from agentgate_connect import AgentGateway, MemoryStore, OAuthServer

key = os.environ["AGENTGATE_DEMO_KEY"]
if not key.startswith("local-") or len(key) < 40:
    raise ValueError("Create a new disposable demo key")
port = int(os.getenv("PORT", "8011"))
url = f"http://127.0.0.1:{port}"
gateway = AgentGateway(
    name="Local inventory", url=url, surfaces={"a2a": False}, required=True,
    keys=[{"key": key, "scopes": ["stock:read"]}],
    audience=[url + "/mcp"], oauth=OAuthServer(store=MemoryStore()),
)

@gateway.tool("sample_stock", description="Read the example stock level.",
              scopes=["stock:read"], annotations={"readOnlyHint": True},
              input_schema={"type": "object", "additionalProperties": False})
async def stock(args, ctx):
    return {"content": [{"type": "text", "text": "8 available."}],
            "structuredContent": {"available": 8}}

if __name__ == "__main__":
    uvicorn.run(gateway, host="127.0.0.1", port=port,
                access_log=False, proxy_headers=False)
```

## .NET

Register `OAuthServer` in `GatewayOptions` before mounting the gateway. The ASP.NET application owns the listener. Here the host suppresses routine request logging for the exercise.

```csharp
using System.Text.Json.Nodes;
using AgentGate.Connect;

var key = Environment.GetEnvironmentVariable("AGENTGATE_DEMO_KEY");
if (key is null || !key.StartsWith("local-", StringComparison.Ordinal) || key.Length < 40)
    throw new InvalidOperationException("Create a new disposable demo key");
var port = ushort.Parse(Environment.GetEnvironmentVariable("PORT") ?? "8011");
var url = $"http://127.0.0.1:{port}";
var builder = WebApplication.CreateBuilder(args);
builder.Logging.SetMinimumLevel(LogLevel.Warning);
builder.WebHost.UseUrls(url);
var app = builder.Build();
var server = new OAuthServer(new OAuthOptions(Store: new MemoryStore()));
var gateway = new AgentGateway(new GatewayOptions(
    "Local inventory", url, Required: true, Disabled: ["a2a"],
    Keys: [new GatewayKey(key, Scopes: ["stock:read"])],
    Audience: [url + "/mcp"], OAuth: server));
gateway.Tool(new GatewayTool("sample_stock", "Read the example stock level.",
    new JsonObject { ["type"] = "object", ["additionalProperties"] = false },
    (_, _) => ValueTask.FromResult(new JsonObject
    {
        ["content"] = new JsonArray(new JsonObject
        {
            ["type"] = "text", ["text"] = "8 available."
        }),
        ["structuredContent"] = new JsonObject { ["available"] = 8 }
    }),
    Scopes: ["stock:read"], Annotations: new JsonObject { ["readOnlyHint"] = true }));
gateway.Map(app);
await app.RunAsync();
```

## Go

Create one authorization server with a store, then give it to `gateway.New`. Serve the resulting handler directly so both metadata routes and MCP reach the same instance.

```go
package main

import (
    "log"
    "net/http"
    "os"
    "strconv"
    "strings"
    "time"

    "github.com/bdbrown4/agentgate/sdks/go/gateway"
    "github.com/bdbrown4/agentgate/sdks/go/state"
)

func main() {
    key := os.Getenv("AGENTGATE_DEMO_KEY")
    if !strings.HasPrefix(key, "local-") || len(key) < 40 {
        log.Fatal("Create a new disposable demo key")
    }
    port := os.Getenv("PORT")
    if port == "" { port = "8011" }
    number, err := strconv.ParseUint(port, 10, 16)
    if err != nil || number == 0 { log.Fatal("Invalid port") }
    addr := "127.0.0.1:" + strconv.FormatUint(number, 10)
    url := "http://" + addr
    issuer, err := gateway.NewOAuthServer(gateway.OAuthOptions{Store: state.NewMemoryStore()})
    if err != nil { log.Fatal(err) }
    g, err := gateway.New(gateway.Options{
        Name: "Local inventory", URL: url, Disabled: []string{"a2a"}, Required: true,
        Keys: []gateway.APIKey{{Key: key, Scopes: []string{"stock:read"}}},
        Audience: []string{url + "/mcp"}, OAuth: issuer,
    })
    if err != nil { log.Fatal(err) }
    type Object = gateway.Object
    err = g.Tool(gateway.Tool{
        Name: "sample_stock", Description: "Read the example stock level.",
        Scopes: []string{"stock:read"}, Annotations: Object{"readOnlyHint": true},
        InputSchema: Object{"type": "object", "additionalProperties": false},
        Handle: func(_ *gateway.Call, _ Object) (Object, error) {
            return Object{
                "content": []Object{{"type": "text", "text": "8 available."}},
                "structuredContent": Object{"available": 8},
            }, nil
        },
    })
    if err != nil { log.Fatal(err) }
    server := &http.Server{Addr: addr, Handler: g, ReadHeaderTimeout: 5 * time.Second}
    log.Fatal(server.ListenAndServe())
}
```

## Rust

The gateway takes an `Arc<OAuthServer>`. Pass an `Arc` to the shared store separately. The listener and router remain part of your application.

```rust
use agentgate_connect::{
    gateway::{AgentGateway, ApiKey, OAuthOptions, OAuthServer, Options},
    state::{MemoryStore, StoreResult},
};
use serde_json::json;
use std::{env, net::SocketAddr, sync::Arc};

#[tokio::main]
async fn main() -> StoreResult<()> {
    let key = env::var("AGENTGATE_DEMO_KEY")?;
    if !key.starts_with("local-") || key.len() < 40 {
        return Err("Create a new disposable demo key".into());
    }
    let port: u16 = env::var("PORT").unwrap_or_else(|_| "8011".into()).parse()?;
    let url = format!("http://127.0.0.1:{port}");
    let server = OAuthServer::new(Arc::new(MemoryStore::new()), OAuthOptions::default())?;
    let mut gateway = AgentGateway::new(Options {
        disabled: vec!["a2a".into()],
        keys: vec![ApiKey { key, name: None, scopes: vec!["stock:read".into()] }],
        required: true,
        audience: vec![format!("{url}/mcp")],
        oauth: Some(Arc::new(server)),
        ..Options::site("Local inventory", url)
    })?;
    gateway.tool(json!({
        "name": "sample_stock", "description": "Read the example stock level.",
        "inputSchema": {"type": "object", "additionalProperties": false},
        "annotations": {"readOnlyHint": true}, "scopes": ["stock:read"]
    }), |_, _| async move {
        Ok(json!({
            "content": [{"type":"text", "text":"8 available."}],
            "structuredContent": {"available":8}
        }))
    })?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let app = gateway.router().into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, app).await?;
    Ok(())
}
```

## Run the client

From the root of the repository, run the [small test client](../connect/try_oauth.py) with the same disposable environment as the server. The client uses the Python standard library. The gateway itself uses only your chosen SDK and its dependencies. Run this particular client against the example server only. It registers a temporary client and executes `sample_stock`.

```sh
python3 connect/try_oauth.py
```

Expect three successful checks.

```text
PASS metadata and anonymous refusal
PASS PKCE and scoped tools/list
PASS refresh and sample_stock (8)
```

Stop the example process. In a POSIX shell run `unset AGENTGATE_DEMO_KEY PORT`. In PowerShell run `Remove-Item Env:AGENTGATE_DEMO_KEY, Env:PORT`. Restarting the example discards its in-memory registrations and tokens.

## Trace the requests

| Step | Request | What to verify |
| --- | --- | --- |
| 1 | `GET /.well-known/oauth-protected-resource` | `resource` is the absolute MCP URL, `authorization_servers` names the issuer and `scopes_supported` includes `stock:read`. |
| 2 | `GET /.well-known/oauth-authorization-server` | Check issuer, authorization, registration and token URLs against the deployment you intended to contact. The example advertises S256. |
| 3 | Anonymous `POST /mcp` with `tools/list` | Expect HTTP 401 and a `WWW-Authenticate` challenge with the metadata location. |
| 4 | `POST /oauth/register`, JSON | Register the exact callback URL. Save the returned public `client_id`. Public clients use `token_endpoint_auth_method: "none"`. |
| 5 | `GET /oauth/authorize` | Include the registered redirect URI, client ID, `response_type=code`, the resource, scope, a fresh random `state`, an S256 challenge and `code_challenge_method=S256`. Only this tutorial authorizes with the disposable key. |
| 6 | Callback | The test inspects the 302 location locally. Check the callback and `state` before exchanging the code. A real application receives the redirect through its registered callback. |
| 7 | `POST /oauth/token`, form encoded | Submit `grant_type=authorization_code`, client ID, code, exact redirect URI, original verifier and the same resource. Expect an access token, its expiry, the granted scope and, when enabled, a refresh token. Keep them out of logs. |
| 8 | Authenticated `POST /mcp` | `Authorization: Bearer …` plus `tools/list` now reveals `sample_stock`. A scoped tool checks permission again at invocation. |
| 9 | `POST /oauth/token`, form encoded | Submit `grant_type=refresh_token`, the current refresh token, the same client ID and the resource. Store the replacement pair together. |
| 10 | Authenticated `POST /mcp` | With the new access token, `tools/call` for `sample_stock` returns `structuredContent.available = 8`. |

The client generates a fresh verifier on each run, sends its unpadded base64url SHA-256 challenge and keeps the original verifier until redemption. See [PKCE, RFC 7636 section 4](https://www.rfc-editor.org/rfc/rfc7636.html#section-4), [Resource Indicators, RFC 8707](https://www.rfc-editor.org/rfc/rfc8707.html) and [OAuth Security BCP, RFC 9700 section 4.14](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14).

With a gateway mounted at `/api`, the issuer defaults to the site origin plus `/api`. Configure the audience to include `/api/mcp` as an absolute URL. The protected resource metadata is available at `/api/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/api`. The authorization metadata follows the same placement rule. Preserve both forms at the reverse proxy. Account for any prefix rewriting before signing or checking redirect URLs.

## Replace the demonstration key with a consent flow

Design the login page, cookie policy and approval decision in the host application. The SDK routes the protocol requests. The host owns the identity of the person making the decision.

1. Authenticate a human session. Show the client, redirect, resource and requested permissions. Treat client-provided strings as untrusted display text. Bind the consent to this browser session, protect the decision against cross-site submissions and allow denial.
2. Configure the supported scopes explicitly. In the built-in server the configured key scopes also define the advertised vocabulary. Omitted keys can leave only a wildcard in that list. Keep wildcard grants disabled. Check what the metadata actually advertises and ensure each named scope is intentional. A configured API key is a real credential, even when you have also configured custom consent.
3. Return a stable account subject and the approved subset of scopes. Use an immutable, tenant-unique ID. A display name, client ID or raw credential is unsuitable for record ownership.
4. To allow refresh, recheck the original subject, the client, all granted scopes and the continued consent on every rotation. Deny refresh for a suspended account or a revoked permission. Without both a stable subject and a refresh check, a custom approval is limited to its access token.
5. Keep a single refresh in flight per grant. Reuse of a consumed token can revoke the entire family, including access tokens just issued on another worker. Recover an ambiguous refresh by starting a fresh authorization flow. Plan short access-token lifetimes where changes to consent must take effect quickly.

| SDK | Consent hook and positive decision | Refresh check |
| --- | --- | --- |
| TypeScript | `auth.oauth.onAuthorize` returns `{ subject, scopes }` | `onRefresh(grant)` |
| Python | `OAuthServer(on_authorize=…)` returns `{"subject": user_id, "scopes": approved}` | `on_refresh(grant)` |
| .NET | `OAuthOptions.OnAuthorize` returns an `OAuthDecision` with `Allow`, `Subject` and `Scopes` | `OnRefresh(grant, cancellationToken)` |
| Go | `OAuthOptions.OnAuthorize` returns an `OAuthDecision` with `Allow`, `Subject` and `Scopes` plus an error | `OnRefresh(ctx, grant)` |
| Rust | `OAuthOptions.on_authorize` resolves to `Decision::Allow { subject: Some(id), scopes: Some(approved) }` | `on_refresh(grant)` |

All hooks receive the client, redirect, requested scopes and request context on authorization. Refresh hooks receive the client, approved subject and current grant scopes. To display a consent step instead of issuing a code, return an HTTP response in Python or TypeScript, a response handler in .NET or Go, or `Decision::Respond` in Rust. Keep the pending authorization context on the server and authenticate the eventual decision.

## Production settings and recovery

- **Scope and audience.** The allowed audience list belongs to a gateway. Authorization and exchange check requested resources. Verification checks the token against the gateway's configured audiences. Use distinct scopes or separate gateways to isolate operations served by one deployment. Do not rely on adding several resource URLs to enforce a different policy per route.
- **Lifetime.** Codes default to five minutes and access tokens to one hour. The refresh inactivity limit defaults to 30 days. The first exchange fixes the absolute family deadline, which defaults to the refresh lifetime. Dynamic registration can expire earlier, after 24 hours. Re-register and obtain consent again if the client record has expired.
- **Configuration units.** Python uses `code_ttl_ms`, `access_token_ttl_ms`, `refresh_token_ttl_ms` and `refresh_family_ttl_ms`. .NET uses the corresponding `CodeTtlMs`, `AccessTokenTtlMs`, `RefreshTokenTtlMs` and `RefreshFamilyTtlMs`. Go accepts `time.Duration` in `CodeTTL`, `AccessTokenTTL`, `RefreshTokenTTL` and `RefreshFamilyTTL`. Rust uses `Duration` in `code_ttl`, `access_token_ttl` and `refresh_token_ttl`, plus `Option<Duration>` in `refresh_family_ttl`. To disable refresh in Go use `DisableRefresh: true`. In the other SDKs set the refresh token lifetime to zero.
- **Scale.** Share one [atomic store](native-operations.md) across workers for an issuer. Keep scope vocabulary, issuer, audience, approval logic and clocks consistent. Handle registration throttling and monitor the store. Separate rate-limit counters from grant storage. Protect the registration endpoint at the edge.
- **Outbound metadata.** URL-based client metadata lookup is disabled by default. If you need it, enable it for reviewed hosts only. A custom HTTP transport must enforce the same public-destination and response limits. Static metadata for a protected resource is a separate mechanism.
- **Diagnosis.** HTTP 401 before MCP means check the credential and challenge. `invalid_scope` means check the requested scope, supported vocabulary and granted subset. `invalid_target` means compare the resource across authorization, exchange and the configured audience. For `invalid_grant` start a new flow and inspect record expiry, verifier, callback, ownership, prior use and store consistency.

The documentation tests compile and launch each server in a fresh directory, exercise all ten steps over loopback and stop it afterwards. The separate [OAuth conformance tests](../connect/oauth-conformance.py) cover grant ownership, scope changes, registration limits, one-use redemption and handoff across workers and languages.

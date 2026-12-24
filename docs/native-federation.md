# Connect existing MCP servers and A2A agents

Suppose a catalog team already operates an MCP server. Your service needs exactly one operation, `menu`. The support team runs a different service that speaks A2A. You want to publish its `plan` skill under the same origin. Who chooses the remote URLs, whose credentials travel upstream and who can read a task on the next request?

The application operator declares the destinations, the selections and the local access rules. The SDK discovers the remote descriptions at startup. Native Python, Go, .NET and Rust gateways perform these exchanges themselves. See [Federation](https://bdbrown4.github.io/agentgate/docs/federation/) for the TypeScript configuration.

## Start with an offline review

Each preview below produces a private plan and builds a local gateway with the remote switch **off**. The code runs without contacting the example hosts. The plan should list `mcp:bakery` and `a2a:help`. After construction the runtime summary should report `disabled`, two configured sources and zero imports. This is a useful first deployment when the upstreams are still being provisioned.

Both selections are public in these examples. Only use them for operations that anonymous callers may access. For a private tool, remove `public`, set a nonempty `scopes` list on the local policy and configure an [identity source](https://bdbrown4.github.io/agentgate/docs/native-identity/) on the gateway. A scoped A2A source applies its scopes to all selected skills on that peer. You can also require a gateway-wide sign-in.

### Python

```python
import asyncio
from agentgate_connect import (
    FederationInventory, create_federated_gateway, plan_federation,
)

async def build():
    site = {"name": "Shop", "url": "https://shop.example.org"}
    config = {
        "controls": {
            "enabled": False,
            "allowedOrigins": ["https://menu.example.org", "https://help.example.org"],
        },
        "mcp": [{
            "namespace": "bakery", "url": "https://menu.example.org/mcp",
            "tools": {"menu": {"public": True}},
        }],
        "a2a": [{
            "namespace": "help", "url": "https://help.example.org/a2a",
            "skills": ["plan"], "public": True,
        }],
    }
    review = {"deployment": "shop-test"}
    report = plan_federation(site, config, review)
    assert len(report["sources"]) == 2
    recorder = FederationInventory(**review)
    app = await create_federated_gateway(site, {**config, "inventory": recorder})
    assert recorder.summary()["disabled"] == 2
    return app, recorder

if __name__ == "__main__":
    asyncio.run(build())
```

Use an ASGI lifespan or async application factory to build the real gateway once on the server's event loop. The function returns the ASGI app and an operator-only handle. Keep the handle out of public routes.

### Go

```go
package shop

import (
    "context"
    "github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func Build(ctx context.Context) (*gateway.Gateway, *gateway.FederationInventory, error) {
    site := gateway.Options{Name: "Shop", URL: "https://shop.example.org"}
    enabled := false
    cfg := gateway.FederationOptions{
        Controls: gateway.FederationControls{
            Enabled: &enabled,
            AllowedOrigins: []string{"https://menu.example.org", "https://help.example.org"},
        },
        MCP: []gateway.FederatedMCP{{
            FederationSource: gateway.FederationSource{
                Namespace: "bakery", URL: "https://menu.example.org/mcp",
            },
            Tools: map[string]gateway.FederatedTool{"menu": {Public: true}},
        }},
        A2A: []gateway.FederatedA2A{{
            FederationSource: gateway.FederationSource{
                Namespace: "help", URL: "https://help.example.org/a2a",
            },
            Skills: []string{"plan"}, Public: true,
        }},
    }
    review := gateway.FederationReview{Deployment: "shop-test"}
    if _, err := gateway.PlanFederation(site, cfg, review); err != nil {
        return nil, nil, err
    }
    recorder, err := gateway.NewFederationInventory(review)
    if err != nil {
        return nil, nil, err
    }
    cfg.Inventory = recorder
    app, err := gateway.NewFederatedGateway(ctx, site, cfg)
    return app, recorder, err
}
```

Pass a startup context with a deadline. Mount the returned `http.Handler` only after construction succeeds. Keep the recorder on a private service object. A non-nil empty `AllowedOrigins` slice denies every source. A nil slice selects the default transport.

### .NET

```csharp
using AgentGate.Connect;

var site = new GatewayOptions("Shop", "https://shop.example.org");
var config = new FederationOptions(
    Mcp: [new FederatedMcp("bakery", "https://menu.example.org/mcp",
        new Dictionary<string, FederatedTool> { ["menu"] = new(Public: true) })],
    A2A: [new FederatedA2A("help", "https://help.example.org/a2a", ["plan"], Public: true)],
    Controls: new FederationControls(
        AllowedOrigins: ["https://menu.example.org", "https://help.example.org"],
        Enabled: false));
var review = new FederationReview("shop-test");
var plan = Federation.Plan(site, config, review);
var recorder = new FederationInventory(review);
var gateway = await Federation.CreateGatewayAsync(site, config with { Inventory = recorder });
if ((int?)recorder.Summary()["disabled"] != 2) throw new InvalidOperationException();
```

Construct the ASP.NET Core handler before the app starts accepting traffic. Use the host cancellation token for discovery and keep the recorder with the gateway singleton.

### Rust

```rust
use agentgate_connect::gateway::{AgentGateway, GatewayResult, Options, federation::*};
use serde_json::json;

async fn build() -> GatewayResult<(AgentGateway, FederationInventory)> {
    let site = Options::site("Shop", "https://shop.example.org");
    let mut config = FederationOptions {
        controls: FederationControls {
            enabled: Some(false),
            allowed_origins: Some(vec![
                "https://menu.example.org".into(), "https://help.example.org".into(),
            ]),
            ..Default::default()
        },
        mcp: vec![FederationSource::new(json!({
            "namespace":"bakery", "url":"https://menu.example.org/mcp",
            "tools":{"menu":{"public":true}}
        }))],
        a2a: vec![FederationSource::new(json!({
            "namespace":"help", "url":"https://help.example.org/a2a",
            "skills":["plan"], "public":true
        }))],
        ..Default::default()
    };
    let review = json!({"deployment":"shop-test"});
    let _plan = plan_federation(&site, &config, &review)?;
    let recorder = FederationInventory::new(&review)?;
    config.inventory = Some(recorder.clone());
    let gateway = create_federated_gateway(site, config).await?;
    assert_eq!(recorder.summary()?["disabled"], 2);
    Ok((gateway, recorder))
}
```

Build inside the application runtime before handing the router to Axum. The cloned recorder shares observations with the gateway. Its snapshot contains detached JSON.

## Enable one source at a time

1. Replace the example origins and paths with reviewed HTTPS endpoints. Remove any unready source. The allowlist accepts origins only, including an explicit port if needed. Paths, credentials, fragments and wildcards are invalid there. The source URL includes its path. An A2A card override must stay on the same origin as the agent.
2. Confirm the peer's wire version. MCP defaults to `2025-11-25` with initialization and session handling. Select `2026-07-28` to use discovery and per-request metadata. A2A uses `0.3` by default and also accepts `1.0`. These settings control the upstream leg independently of the local client's version.
3. Choose the service identity for each peer. If the peer requires it, attach a host-side headers callback to the source. It runs for each exchange. Keep private values in the service's secret manager. Browser cookies, caller authorization, the incoming MCP session and protocol headers stay on the local leg. Protocol headers, the request ID and any session on the remote leg belong to the gateway.
4. Set a bounded timeout in milliseconds. The default is 10 seconds per exchange. The restricted transport checks public addresses at connection time. Redirects are refused and upstream responses are bounded at 4 MiB. A host-supplied transport is trusted application code and cannot be combined with the restricted origin list. Keep loopback HTTP confined to isolated tests.
5. Switch on discovery and build a new gateway. Failure to import a selected operation aborts the composition. A disabled startup returns a gateway with only the local operations. Changing a live switch to true cannot create imports that were skipped at startup. Rebuild to change destinations or selections.
6. Inspect the private snapshot and a caller's `tools/list`. The local tool is `bakery__menu`. The host must set any reviewed `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` explicitly. The gateway discards remote hints. Hints describe expected behavior to the client. Local scopes and approvals control execution.

To stop new calls quickly, replace the fixed toggle with a host callback. Python accepts a callable in `controls.enabled`, Go and .NET use `Controls.Check` and Rust uses `controls.check`. The SDK consults it before an exchange and again after resolving credentials. Treat an unavailable switch as a denial. A switch cannot undo work already accepted upstream.

## Resume a remote task

Address the first message with the local skill ID `help__plan` in the `agentgate.skill` metadata field. A subsequent request can carry the local task or context handle returned by the gateway. Keep those handles opaque. The gateway maps them back to remote IDs and checks the original caller, skill, access and destination again. A different caller should see an unknown task. A raw peer ID is invalid input.

For multiple workers give each process the same canonical public origin and base path, compatible identity rules, the same source configuration and a shared task and binding store. Python uses the gateway's `state` for bindings. Go and .NET use `FederationOptions.Store` and Rust uses `FederationOptions.store`. Set the A2A task store separately. Bindings expire after 24 hours. Local memory alone loses the mapping at restart. Keep storage private and isolate independent deployments with separate namespaces.

## Review change before rollout

Save a private snapshot after a successful discovery. Use `compare_federation_inventories` in Python or Rust, `gateway.CompareFederationInventories` in Go or `FederationInventory.Compare` in .NET. Compare two reports with the same deployment label. Inventory uses fingerprints for sensitive destinations and contract data. It still describes your internal topology.

| Result | Decision |
| --- | --- |
| `coverage=plan` | At least one side describes configuration. Verify the live contracts before rollout. |
| `coverage=imports` | Both sides include runtime evidence. Inspect version, protocol, availability, contract and policy changes. |
| `incomplete=true` | A source failed, was disabled or lacks evidence. Repeat discovery before accepting the candidate. |
| `reviewRequired=true` | Have an operator inspect the differences. Metadata-only changes appear separately. |

Keep aggregate monitoring limited to the protocol, namespace, operation, duration and outcome. The built-in event excludes request arguments, payloads, URLs and credentials. Raw configuration, review reports and your own logs still need a private boundary.

The [federation conformance suite](https://github.com/bdbrown4/agentgate/blob/main/connect/federation-conformance.py) uses temporary local HTTP peers. It checks discovery, pagination, service headers, cancellation, deadlines, inventory drift and handoffs between different languages on SQLite, Redis and PostgreSQL. These fixtures provide reproducible wire tests. Run a separate staging exercise against each real service before turning on an import.

# Deliver a report once and recover its response

If several routes can perform the same purchase or fulfillment, [share an effect claim and test recovery](transactions.md). Each route must still check its own authorization, terms and proof.

**Experimental · HTTP Payment draft 01 and MCP payment transport draft 00 · One-time charge**

A client requests a $1.75 report. It pays, the server generates the report and the connection closes before the response arrives. A retry should let the client collect the report it paid for without generating a new purchase. AgentGate separates verification of the proof from recording delivery.

This profile covers one-time charges for HTTP resources and MCP tools. It leaves wallet UX, payment method selection by the customer, verification against the actual processor, refunds and settlement to the application. A paid resource can be registered independently of ACP checkout or the [merchant payment routes](https://bdbrown4.github.io/agentgate/docs/native-payments/).

## What a client sees

| Stage | HTTP | MCP |
| --- | --- | --- |
| Request the protected resource | `GET /report` or a configured POST | `tools/call` with business arguments |
| Learn the price and method | `402` with `WWW-Authenticate: Payment …` and a JSON challenge | JSON-RPC error `-32042` with the challenge in `error.data` |
| Retry after approval | Repeat the original request with `Authorization: Payment <credential>`, or `Payment-Authorization` when the challenge selects it | Keep the original arguments. Put the credential in `params._meta["org.paymentauth/credential"]` |
| Obtain the result | Read the body and `Payment-Receipt` | Read the tool result and `_meta["org.paymentauth/receipt"]` |

For signed-in resources keep the ordinary bearer identity in `Authorization`. The selected payment header lets the two credentials coexist. Keep both out of query strings, analytics, caches and application logs. Check the realm, amount, currency, recipient and requested operation before asking for consent. Do not acquire another credential just because a network request timed out.

## Exercise delivery and replay

Run the following code with `AGENTGATE_ALLOW_SANDBOX=1` in an isolated
development process. See the [per-command examples](native-payments.md#run-the-same-operation-twice).
Never deploy the sandbox method or enable the test flag in production.

The examples act as both sides of a local simulation. They issue a challenge, supply a sandbox proof, record a small result and verify that the next call has no new claim on delivery. No payment network is contacted. The two fixture strings are test keys. Load independent secrets from your trusted deployment environment in a real setup. Share the challenge key, realm, clock assumptions, method configuration and state namespace across workers.

### Python

```python
import asyncio
from agentgate_connect import MemoryStore
from agentgate_connect import payments as p


async def example():
    method = p.SandboxMppMethod("proof-fixture")
    mpp = p.Mpp(MemoryStore(), realm="shop.example", challenge_key="challenge-fixture",
                methods=[method], default_method="sandbox")
    terms = {"report": "weekly", "amount": {"currency": "USD", "decimals": 2, "minor": 175}}
    challenge = mpp.issue(terms)
    token = p.encode_credential({
        "challenge": p.serialize_challenge(challenge),
        "payload": method.issue(challenge["id"]),
    })
    purchase = await mpp.verify(token, terms)
    assert purchase["claim"]
    recorded = await mpp.record(purchase, {"reportId": "weekly-7"})
    assert recorded
    replay = await mpp.verify(token, terms)
    assert replay["receipt"] == purchase["receipt"] and not replay.get("claim")
    result = await mpp.outcome(challenge["id"])
    assert result["delivered"]["reportId"] == "weekly-7"


asyncio.run(example())
```

### .NET

```csharp
using System.Text.Json.Nodes;
using AgentGate.Connect;
using AgentGate.Connect.Payments;

using var store = new MemoryStore();
var method = new SandboxMppMethod("proof-fixture");
var mpp = new Mpp(store, "shop.example", "challenge-fixture", [method], "sandbox");
var terms = JsonNode.Parse("""
    {"report":"weekly","amount":{"currency":"USD","decimals":2,"minor":175}}
    """)!.AsObject();
var challenge = mpp.Issue(terms);
var id = (string)challenge["id"]!;
var token = Mpp.EncodeCredential(new JsonObject
{
    ["challenge"] = Mpp.SerializeChallenge(challenge),
    ["payload"] = method.Issue(id)
});
var purchase = await mpp.VerifyAsync(token, terms);
if (purchase["claim"] is null ||
    !await mpp.RecordAsync(purchase, new JsonObject { ["reportId"] = "weekly-7" }))
    throw new InvalidOperationException("No delivery claim");
var replay = await mpp.VerifyAsync(token, terms);
var result = await mpp.OutcomeAsync(id);
if (!JsonNode.DeepEquals(purchase["receipt"], replay["receipt"])
    || replay["claim"] is not null || (string?)result?["delivered"]?["reportId"] != "weekly-7")
    throw new InvalidOperationException("Delivery could not be recovered");
```

### Go

```go
package main

import (
    "context"
    "reflect"

    p "github.com/bdbrown4/agentgate/sdks/go/payments"
    "github.com/bdbrown4/agentgate/sdks/go/state"
)

type object = map[string]any

func checked[T any](v T, err error) T {
    if err != nil { panic(err) }
    return v
}

func main() {
    ctx := context.Background()
    method := checked(p.NewSandboxMPPMethod("proof-fixture"))
    mpp := checked(p.NewMPP(p.MPPOptions{
        Store: state.NewMemoryStore(), Realm: "shop.example", ChallengeKey: "challenge-fixture",
        Methods: []p.MPPMethod{method}, DefaultMethod: "sandbox",
    }))
    terms := object{"report": "weekly", "amount": object{"currency": "USD", "decimals": 2, "minor": 175}}
    challenge := checked(mpp.Issue(terms, p.MPPIssueOptions{}))
    id := challenge["id"].(string)
    token := checked(p.EncodeCredential(object{
        "challenge": checked(p.SerializeChallenge(challenge)), "payload": method.Issue(id),
    }))
    purchase := checked(mpp.Verify(ctx, token, terms, ""))
    if purchase["claim"] == nil || !checked(mpp.Record(ctx, purchase, object{"reportId": "weekly-7"})) {
        panic("no delivery claim")
    }
    replay := checked(mpp.Verify(ctx, token, terms, ""))
    result := checked(mpp.Outcome(ctx, id))
    if replay["claim"] != nil || !reflect.DeepEqual(replay["receipt"], purchase["receipt"]) ||
        result["delivered"].(object)["reportId"] != "weekly-7" {
        panic("delivery could not be recovered")
    }
}
```

### Rust

```rust
use agentgate_connect::{payments::*, state::{MemoryStore, StoreResult}};
use serde_json::json;
use std::sync::Arc;

#[tokio::main]
async fn main() -> StoreResult<()> {
    let method = Arc::new(SandboxMppMethod::new(Some("proof-fixture"))?);
    let mpp = Mpp::new(Arc::new(MemoryStore::new()), "shop.example", "challenge-fixture",
                       vec![method.clone()], "sandbox")?;
    let terms = json!({
        "report": "weekly", "amount": {"currency": "USD", "decimals": 2, "minor": 175}
    });
    let challenge = mpp.issue(&terms, &json!({}))?;
    let id = challenge["id"].as_str().unwrap();
    let token = encode_credential(&json!({
        "challenge": serialize_challenge(&challenge)?, "payload": method.issue(id)
    }));
    let purchase = mpp.verify(&token, &terms, None).await?;
    assert!(purchase["claim"].is_string());
    assert!(mpp.record(&purchase, &json!({"reportId":"weekly-7"})).await?);
    let replay = mpp.verify(&token, &terms, None).await?;
    assert!(replay["claim"].is_null());
    assert_eq!(purchase["receipt"], replay["receipt"]);
    assert_eq!(mpp.outcome(id).await?.unwrap()["delivered"]["reportId"], "weekly-7");
    Ok(())
}
```

## Mount a paid handler

Use the mounted resource for normal gateway traffic. It handles challenge generation, request binding, verification, claim renewal, recording and replay. The direct example demonstrates the primitive operations for applications that supply their own transport. A custom transport must supply **all** material request terms, including identity when relevant, and the transport's own protection against accidental caching.

| SDK | HTTP resource | Optional MCP declaration |
| --- | --- | --- |
| TypeScript | `mountMpp(gateway, options)` | `mcpTool` |
| Python | `mount_mpp(gateway, mpp=mpp, path="/report", price=price, deliver=handler)` | `MppTool` via `mcp_tool` |
| .NET | `new MppResource(mpp, "/report", price, handler).Mount(gateway)` | `McpTool` |
| Go | `payments.MountMPP(gateway, resource)` with `payments.MPPResource` | `*payments.MPPTool` |
| Rust | `MppResource::new(mpp, "/report", price, handler).mount(&mut gateway)` | `MppTool` |

An HTTP handler builds the response from the request and delivery context. The MCP handler receives the tool arguments and its delivery context. Both must treat the fulfillment ID as an idempotency key for any write, including external requests to render a report. Restrict the returned data to a bounded response suitable for storing and replaying. Keep secrets, cookies, unbounded downloads and streaming bodies out of that response.

The mounted handlers bind the operation to its price and method, including the asset network when configured. An authenticated request binds an opaque account value. The ordinary HTTP binding also covers the resource and query. A POST includes a digest of the body. An MCP call binds the tool name and its arguments. The encoded challenge is readable by the client. Minimize the request data even when the proof is protected. If you override the HTTP request mapping, include all business fields that can change the result.

For the ordinary HTTP binding, keep the original query order. For example, `?q=O'Reilly` is signed as `?q=O%27Reilly`. A bare `?` gives an empty query. Proxy rewrites can change the signed request. Test a challenge from each worker on the next worker before switching traffic.

### Upgrade a live route

Stop issuing challenges and let outstanding challenges expire, including those priced in a network-specific asset. Reconcile accepted payments and retain unresolved delivery evidence. Stop every previous writer before the [shared-store cutover](migration.md#upgrading-shared-journals). Check that signed-in resources require a user credential as well as payment evidence. In TypeScript, `auth: true` enforces sign-in even when gateway-wide authentication is optional.

## Handle failure without charging again

A challenge normally lasts five minutes. The delivery claim lasts 30 seconds by default and the mounted handler renews it while fulfilling. These are separate clocks. The short claim lets another worker recover after a crash. The original worker loses permission to record the result once the claim changes. Your external system must deduplicate by fulfillment ID in case both workers reached it.

- **A verified receipt with a live claim** gives that worker responsibility for delivery. Use `record` only for a completed result. Check its boolean result. In a custom handler renew a long-running claim and stop work if renewal fails.
- **A verified receipt with no claim** indicates that the response has already been recorded. Read the outcome and replay the recorded result. Never rerun the business callback solely because verification succeeded.
- **An operation in progress** means another worker is still responsible or the evidence is incomplete. Keep the original credential. Respect the retry indication and inspect the recorded outcome before proceeding.
- **Retryable delivery failure** lets a worker recover delivery using the same payment evidence while valid. **Refund review** requires a merchant decision. Preserve the receipt, stop automatic retries and direct the customer to support. AgentGate does not automatically issue a refund.
- **An expired credential after a network failure** requires the merchant to check its retained processor evidence before the client is asked to pay again. Durable order history belongs in the merchant system. The short-lived replay store is insufficient for that purpose.

See the [five-language transport tests](https://github.com/bdbrown4/agentgate/blob/main/connect/mpp-conformance.py) for complete exchanges, failure states and concurrent worker examples. The pinned [HTTP Payment draft](https://www.ietf.org/archive/id/draft-httpauth-payment-01.html) and [MCP binding](https://paymentauth.org/draft-payment-transport-mcp-00.pdf) are works in progress. Validate the exact method, wallet and draft you deploy.

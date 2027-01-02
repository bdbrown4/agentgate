# From a basket to an authorized order

If several routes can perform the same purchase or fulfillment, [share an effect claim and test recovery](transactions.md). Each route must still check its own authorization, terms and proof.

**Experimental · ACP 2026-04-17 and AgentGate’s flat AP2 merchant profile**

An agent selects two loaves. The store calculates a $20 total. The buyer can still change the order. A checkout session tracks this negotiation. Charging requires a separate completion step. A merchant that requires signed consent can verify both mandates at that step.

The examples create a session against a sandbox catalog. They stop before payment and assert that the SDK accepted the request. The request runs in the same process as the gateway. There is no server to expose or credential to provision. The literal `fixture-key` exists only to exercise the authenticated route in this test. Replace it with your [identity integration](https://bdbrown4.github.io/agentgate/docs/native-identity/) before starting a listener.

## Make the first request

Use `AGENTGATE_ALLOW_SANDBOX=1` only in the local process that runs the
[sandbox example](native-payments.md#run-the-same-operation-twice).
The test merchant simulates checkout. Never carry its configuration or
fixture key into a deployed application.

The session has two separate version concepts. Send `API-Version: 2026-04-17` on every request. The gateway also accepts `2026-01-16` for compatibility and identifies the implemented snapshot in its responses. Send a new `Idempotency-Key` for each distinct POST, including create, edit and cancel. Preserve the same key and body for a retry.

### Python

Use HTTPX's in-process ASGI transport. The sandbox's unit price is 1,000 USD cents.

```python
import asyncio
import httpx
from agentgate_connect import AgentGateway, MemoryStore
from agentgate_connect import payments as p


async def create_session():
    store = MemoryStore()
    app = AgentGateway(name="Shop", url="https://shop.example", required=True,
                       keys=[{"key": "fixture-key", "scopes": ["payments:read"]}])
    processor = p.SandboxMethod()
    engine = p.PaymentsEngine(store, [processor])
    merchant = p.SandboxAcpMerchant({
        "sliced": dict(name="Sliced loaf", price=p.money(1000, p.money_format("USD", 2)))
    })
    p.mount_acp(app, engine=engine, merchant=merchant, store=store)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="https://shop.example") as client:
        response = await client.post("/checkout_sessions",
            headers={"Authorization": "Bearer fixture-key", "API-Version": "2026-04-17",
                     "Idempotency-Key": "basket-7"},
            json={"line_items": [{"id": "sliced", "quantity": 2}]})
    assert response.status_code == 201 and response.json()["totals"][-1]["amount"] == 2000
    assert processor.captures == 0


asyncio.run(create_session())
```

### .NET

An ASP.NET Core `DefaultHttpContext` can exercise the complete request delegate without opening a port. This example uses a C# raw string for the body.

```csharp
using AgentGate.Connect;
using AgentGate.Connect.Payments;
using Microsoft.AspNetCore.Http;
using System.Text;
using System.Text.Json.Nodes;

using var store = new MemoryStore();
var app = new AgentGateway(new("Shop", "https://shop.example", Required: true,
    Keys: [new("fixture-key", Scopes: ["payments:read"])]));
var processor = new SandboxMethod();
var engine = new PaymentsEngine(store, [processor]);
var merchant = new SandboxAcpMerchant(new Dictionary<string, SandboxAcpProduct>
{
    ["sliced"] = new("Sliced loaf", new Money(1000, new MoneyFormat("USD", 2)))
});
new AcpSurface(engine, merchant, store).Mount(app);
var ctx = new DefaultHttpContext();
var request = ctx.Request;
request.Scheme = "https";
request.Host = new HostString("shop.example");
request.Path = "/checkout_sessions";
request.Method = "POST";
request.ContentType = "application/json";
request.Headers.Authorization = "Bearer fixture-key";
request.Headers["API-Version"] = "2026-04-17";
request.Headers["Idempotency-Key"] = "basket-7";
var body = """{"line_items":[{"id":"sliced","quantity":2}]}""";
using var input = new MemoryStream(Encoding.UTF8.GetBytes(body));
request.Body = input;
request.ContentLength = input.Length;
using var output = new MemoryStream();
ctx.Response.Body = output;
await app.HandleAsync(ctx);
var totals = JsonNode.Parse(output.ToArray())?["totals"]?.AsArray();
if (ctx.Response.StatusCode != 201 || (int?)totals?.Last()?["amount"] != 2000
    || processor.Captures != 0)
    throw new InvalidOperationException("Unexpected session");
```

### Go

The native gateway implements `http.Handler`. Use the same recorder you would use for an ordinary Go handler.

```go
package main

import (
    "encoding/json"
    "net/http/httptest"
    "strings"

    ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
    p "github.com/bdbrown4/agentgate/sdks/go/payments"
    "github.com/bdbrown4/agentgate/sdks/go/state"
)

func main() {
    app, err := ag.New(ag.Options{
        Name: "Shop", URL: "https://shop.example", Required: true,
        Keys: []ag.APIKey{{Key: "fixture-key", Scopes: []string{"payments:read"}}},
    })
    if err != nil { panic(err) }
    store := state.NewMemoryStore()
    processor := p.NewSandboxMethod()
    engine := p.NewPaymentsEngine(store, processor)
    usd := p.MoneyFormat{Code: "USD", Decimals: 2}
    merchant, err := p.NewSandboxACPMerchant(p.SandboxACPOptions{
        Catalog: map[string]p.SandboxACPProduct{
            "sliced": {Name: "Sliced loaf", Price: p.Money{Minor: 1000, Format: usd}},
        },
    })
    if err != nil { panic(err) }
    _, err = p.MountACP(app, p.ACPSurface{
        Engine: engine, Merchant: &merchant.ACPMerchantHost, Store: store,
    })
    if err != nil { panic(err) }
    body := `{"line_items":[{"id":"sliced","quantity":2}]}`
    req := httptest.NewRequest("POST", "https://shop.example/checkout_sessions", strings.NewReader(body))
    req.Header.Set("Content-Type", "application/json")
    req.Header.Set("Authorization", "Bearer fixture-key")
    req.Header.Set("API-Version", "2026-04-17")
    req.Header.Set("Idempotency-Key", "basket-7")
    out := httptest.NewRecorder()
    app.ServeHTTP(out, req)
    var session struct{ Totals []struct{ Amount int } }
    if err := json.Unmarshal(out.Body.Bytes(), &session); err != nil { panic(err) }
    if out.Code != 201 || len(session.Totals) == 0 ||
        session.Totals[len(session.Totals)-1].Amount != 2000 || processor.Captures() != 0 {
        panic("unexpected session")
    }
}
```

### Rust

Mount the surface before wrapping the gateway in `Arc`. The underlying store can be shared between the engine and session handlers.

```rust
use agentgate_connect::{
    gateway::{AgentGateway, ApiKey, Options},
    payments::*,
    state::{MemoryStore, StoreResult},
};
use axum::{body::{Body, to_bytes}, http::Request};
use serde_json::Value;
use std::sync::Arc;

#[tokio::main]
async fn main() -> StoreResult<()> {
    let mut app = AgentGateway::new(Options {
        required: true,
        keys: vec![ApiKey {
            key: "fixture-key".into(), name: None, scopes: vec!["payments:read".into()],
        }],
        ..Options::site("Shop", "https://shop.example")
    })?;
    let store = Arc::new(MemoryStore::new());
    let processor = Arc::new(SandboxMethod::new(vec![]));
    let engine = PaymentsEngine::new(store.clone(), vec![processor.clone()]);
    let price = Money::new(1000, MoneyFormat::new("USD", 2, None)?)?;
    let merchant = SandboxAcpMerchant::new(
        [("sliced".into(), ("Sliced loaf".into(), price))].into(), "USD", None, None,
    )?;
    AcpSurface::new(Arc::new(engine), Arc::new(merchant), store).mount(&mut app)?;
    let request = Request::post("/checkout_sessions")
        .header("host", "shop.example")
        .header("content-type", "application/json")
        .header("authorization", "Bearer fixture-key")
        .header("api-version", "2026-04-17")
        .header("idempotency-key", "basket-7")
        .body(Body::from(r#"{"line_items":[{"id":"sliced","quantity":2}]}"#))?;
    let response = Arc::new(app).handle(request).await;
    assert_eq!(response.status(), 201);
    let bytes = to_bytes(response.into_body(), 65_536).await?;
    let session: Value = serde_json::from_slice(&bytes)?;
    assert_eq!(session["totals"].as_array().unwrap().last().unwrap()["amount"], 2000);
    assert_eq!(processor.captures(), 0);
    Ok(())
}
```

## Let the buyer finish or walk away

| Operation | Minimum ACP grant | Merchant responsibility |
| --- | --- | --- |
| `POST /checkout_sessions` | `payments:read` or `payments:pay` | Resolve item IDs and quantities, calculate totals and expose eligible fulfillment and handlers |
| `GET /checkout_sessions/{id}` | Same | Return the owner's current session. Another user sees a missing session |
| `POST /checkout_sessions/{id}` | Same | Validate edits, reprice, record the new revision and notify the buyer about changes |
| `POST /checkout_sessions/{id}/cancel` | Same | Close an open session. Cancellation cannot undo a completed purchase |
| `POST /checkout_sessions/{id}/complete` | `payments:pay` | Verify the delegated credential and any mandatory consent, dispatch once and create the order |

Pay attention to the name of the read grant. In this ACP adapter it allows editing and canceling unpaid sessions. For a genuinely read-only browsing experience expose the [catalog](https://bdbrown4.github.io/agentgate/docs/native-ucp/) alone.

A client with a ready session should show all lines, fulfillment, fees and the total to the buyer. The merchant must bind the chosen handler, customer, session and amount to the token. Keep the credential outside agent messages, receipts and diagnostics.

For the [2026-04-17 checkout schema](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/blob/main/spec/2026-04-17/openapi/openapi.agentic_checkout.yaml), send `payment_data.handler_id` and `payment_data.instrument.credential.token`. The following body illustrates the sandbox shape. Actual handler IDs, instrument details and credentials come from the merchant and its configured processor.

```json
{
  "payment_data": {
    "handler_id": "sandbox_token",
    "instrument": {
      "type": "card",
      "credential": { "type": "sandbox", "token": "TEST_TOKEN" }
    }
  }
}
```

Older integrations can still supply `payment_data.token` alone. A malformed nested credential or conflicting values fail validation. A supplied buyer is retained on the session. During recovery, keep the same buyer.

The price callback receives only the requested item IDs and quantities. Preserve every line, including repeated IDs. The totals callback receives the priced lines and the validated fulfillment selections. For example, a shipping choice can be `{"type":"shipping","shipping":{"option_id":"ground","item_ids":["sliced"]}}` inside `selected_fulfillment_options`. The option must have been offered, and each assigned item must exist and appear in at most one selection. Compute shipping and taxes in merchant code. Confirm the total equals the sum of the line subtotals, taxes and shipping less the discount, using the currency’s ISO 4217 minor unit scale.

### Recover safely

- Store the session ID and each operation's idempotency key on the client. Retry the same operation with its original body. A cached response has `Idempotent-Replayed: true`. A changed request using the same key returns `422 idempotency_conflict`.
- If a worker is still processing the key, observe `409 idempotency_in_flight` and `Retry-After`. Concurrent changes to one session also require a retry. Always reread the session before applying an edit after a conflict.
- An approval response can return `202` and a `Location` link. A person must approve the exact terms. Repeat completion with the same key. A price change requires another decision. A session in `complete_in_progress` may already represent a real charge.
- If a result is ambiguous, reconcile the operation using provider evidence. Preserve its key across workers. An order-writing hook must be idempotent too. Keep a recovery record if payment succeeds and order creation fails.
- Treat `expires_at` as the first instant an open session is expired. Submit a new payment request before that deadline. If a payment may already have reached the processor, look up the existing attempt. Expiry alone tells you nothing about whether it succeeded.
- Sessions and replay entries default to 24 hours. Preserve unresolved payment evidence and store order history separately. See the [shared payment rollout](migration.md#typescript-441-and-connect-141). Before upgrading, drain workers that write the legacy key format. Use the same atomic store and namespace on all workers. See [operation recovery](https://bdbrown4.github.io/agentgate/docs/payments/) for the payment engine's separate recovery lifecycle.

## Require AP2 consent

AgentGate implements an experimental **flat** merchant profile based on [AP2 v0.2](https://github.com/google-agentic-commerce/AP2/blob/v0.2.0/docs/ap2/specification.md). Check the wire format with your wallet before relying on it. The introductory session above enables neither mandate processing nor payment authorization.

In an ACP completion, `mandates.checkout` and `mandates.payment` each carry one closed presentation. A delegation also supplies the ordered arrays `mandates.open_checkout` and `mandates.open_payment` as applicable. Each child binds the previous presentation with `sd_hash`. A nested `delegate_payload` and a concatenated `open~~closed` chain are outside this profile. Reformatting signed credentials breaks verification. Require compatible issuance from the wallet before enabling the route.

1. Pin the keys for the merchant’s signed checkout separately from the keys that establish trust in checkout and payment mandate issuers. Configure the merchant identity and all three key sets. Pin key IDs and algorithms from the trusted issuers. The profiles cover ES256, EdDSA with Ed25519 and RS256. Never take the trusted key set from the presented transaction.
2. Produce a signed checkout for the current revision in the merchant host's checkout signing callback. Keep the exact returned representation. Reissue it after a change to the terms. A client supplies the corresponding checkout and payment presentations in `mandates` along with any required key binding and delegations.
3. Attach the verifier to the engine before mounting ACP. Configure ACP to require AP2 if the merchant contract calls for it. Enabling that requirement without a verifier is a configuration error. Standalone verifier calls are also available for merchant-owned orchestration.
4. Verify the seller, approved item IDs and quantities, total, currency, presentation age, audience, nonce and applicable limits against trusted state. Check the payment's transaction ID against the checkout hash. A matching dollar total alone cannot authorize a different basket. Enforce the wallet's replay policy and persist consumed nonces at the host boundary.
5. Preserve the returned mandate evidence together with the journal and the processor's separate transaction reference. A signed consent receipt attests to the mandate. Settlement requires separate processor evidence.

| SDK | Construct the verifier | Attach to the engine |
| --- | --- | --- |
| TypeScript | `new Ap2Verifier({ ...options, trustedMerchantKeys })` | Pass `ap2` in the engine options |
| Python | `Ap2Verifier(merchant, checkout_keys, trusted_payment_keys=payment_keys, trusted_merchant_keys=merchant_keys)` | `PaymentsEngine(store, methods, ap2=verifier)` |
| .NET | `new Ap2Verifier(merchant, checkoutKeys, paymentKeys, trustedMerchantKeys: merchantKeys)` | Set the `Ap2` property during initialization |
| Go | `payments.NewAP2Verifier(options)` with `options.TrustedMerchantKeys` | Set `engine.AP2` before mounting |
| Rust | `Ap2Verifier::new(merchant, checkout_keys, Some(payment_keys))?.with_merchant_keys(merchant_keys)` | Set `engine.ap2 = Some(Arc::new(verifier))` before sharing the engine |

Verification uses public JWKs. If the merchant issues signed receipts, load the private signing material from a dedicated secret store. Rust's `Ap2ReceiptKey` takes DER bytes with PKCS#8 for ES256 and Ed25519 or PKCS#1 for RSA. The other examples in the test suite use private JWKs. Keep the transaction signer and the authentication provider independent.

For runnable, short-lived test credentials and the precise wire shapes, see the [AP2 fixture](https://github.com/bdbrown4/agentgate/blob/main/connect/ap2-conformance.py) and [ACP lifecycle](https://github.com/bdbrown4/agentgate/blob/main/connect/acp-conformance.py). They test refusals as well as acceptance, including a different buyer, a changed basket, stale signatures, key selection, duplicate completion and worker recovery. These tests cover AgentGate's pinned profiles. Plan a separate compatibility test with the specific wallet and provider you will use.

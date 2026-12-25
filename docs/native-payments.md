# What happens if the same $20 order arrives twice?

**Experimental · Python, .NET, Go and Rust · Sandbox only in these examples**

Two sliced loaves cost $10 each. A shopper approves the order, the merchant accepts it and the buyer's connection drops. The next request should recover that order. A second capture would be a real problem. The examples below exercise that boundary entirely in memory. They run the payment engine twice, check the result and count the provider's simulated captures.

The [TypeScript payment guide](https://bdbrown4.github.io/agentgate/docs/payments/) describes the same journal, approval and provider contracts. Every language owns its gateway and store connections. Importing a module never enables payment routes. No credentials, external processor, customer data or network calls are involved below.

## Choose the integration

| What the application needs | Entry point | Who owns the last step |
| --- | --- | --- |
| Quote an item or dispatch a merchant operation | Payment engine and optional payment routes below | The merchant configures its processor and settlement checks |
| Operate a checkout session with a delegated credential | [ACP checkout](https://bdbrown4.github.io/agentgate/docs/native-checkout/) | The merchant reprices the basket and redeems the token |
| Verify signed consent for a specific checkout | [AP2 verification](https://bdbrown4.github.io/agentgate/docs/native-checkout/) | The host pins verification keys and supplies the exact basket |
| Grant access after proof of payment | [Paid HTTP and MCP resources](https://bdbrown4.github.io/agentgate/docs/native-mpp/) | The payment method verifies evidence and the resource handler supplies the result |
| Publish a catalog or hand off a cart | [UCP shopping](https://bdbrown4.github.io/agentgate/docs/native-ucp/) | The merchant chooses which operations to support |

## Run the same operation twice

Use the native package and runtime for your application. Examples supply a test principal with one action. In a real handler take identity from authenticated request context, require the action, check the shopper's consent, load the item from your catalog, then calculate the final terms on the server. The low-level engine trusts its host. Passing client-supplied prices, grants or a principal straight through would make the caller its own authority.

### Python

```python
import asyncio
from agentgate_connect import MemoryStore, Principal
from agentgate_connect import payments as p


async def main():
    usd = p.money_format("USD", 2)
    processor = p.SandboxMethod()
    engine = p.PaymentsEngine(MemoryStore(), [processor])
    shopper = Principal("sample", "Shopper", ("payments:pay",))
    p.require_payment_scope(shopper.scopes, "pay")
    terms = dict(
        merchant="Shop", action="checkout:pay", tool="buy",
        items=[dict(id="sliced", quantity=2, unit=p.money(1000, usd))],
        total=p.money(2000, usd), idempotency_key="order-7",
    )
    first = await engine.pay(shopper, **terms)
    second = await engine.pay(shopper, **terms)
    assert first["result"] == "paid"
    assert second["result"] == "already-paid"
    assert processor.captures == 1


asyncio.run(main())
```

### .NET

```csharp
using System.Text.Json.Nodes;
using AgentGate.Connect;
using AgentGate.Connect.Payments;

using var store = new MemoryStore();
var processor = new SandboxMethod();
var engine = new PaymentsEngine(store, [processor]);
var shopper = new Principal("sample", "Shopper", ["payments:pay"]);
PaymentRules.Require(shopper.Scopes, "pay");
var usd = new MoneyFormat("USD", 2);
var terms = new JsonObject
{
    ["merchant"] = "Shop", ["action"] = "checkout:pay", ["tool"] = "buy",
    ["items"] = new JsonArray(new JsonObject
    {
        ["id"] = "sliced", ["quantity"] = 2, ["unit"] = new Money(1000, usd).ToJson()
    }),
    ["total"] = new Money(2000, usd).ToJson(),
    ["idempotencyKey"] = "order-7"
};
var first = await engine.PayAsync(shopper, terms);
var second = await engine.PayAsync(shopper, terms);
if ((string?)first["result"] != "paid" || (string?)second["result"] != "already-paid"
    || processor.Captures != 1)
    throw new InvalidOperationException("Unexpected capture or replay");
```

### Go

```go
package main

import (
    "context"

    "github.com/bdbrown4/agentgate/sdks/go/gateway"
    p "github.com/bdbrown4/agentgate/sdks/go/payments"
    "github.com/bdbrown4/agentgate/sdks/go/state"
)

func main() {
    processor := p.NewSandboxMethod()
    engine := p.NewPaymentsEngine(state.NewMemoryStore(), processor)
    shopper := gateway.Principal{ID: "sample", Name: "Shopper", Scopes: []string{"payments:pay"}}
    if err := p.RequirePaymentScope(shopper.Scopes, "pay"); err != nil {
        panic(err)
    }
    usd := p.MoneyFormat{Code: "USD", Decimals: 2}
    terms := p.PayInput{
        Principal: shopper, Merchant: "Shop", Action: "checkout:pay", Tool: "buy",
        Items: []p.Item{{ID: "sliced", Quantity: 2, Unit: p.Money{Minor: 1000, Format: usd}}},
        Total: p.Money{Minor: 2000, Format: usd}, IdempotencyKey: "order-7",
    }
    for _, want := range []string{"paid", "already-paid"} {
        result, err := engine.Pay(context.Background(), terms)
        if err != nil {
            panic(err)
        }
        if result["result"] != want || processor.Captures() != 1 {
            panic("unexpected capture or replay")
        }
    }
}
```

### Rust

```rust
use agentgate_connect::{
    gateway::Principal,
    payments::*,
    state::{MemoryStore, StoreResult},
};
use serde_json::json;
use std::sync::Arc;

#[tokio::main]
async fn main() -> StoreResult<()> {
    let processor = Arc::new(SandboxMethod::new(vec![]));
    let engine = PaymentsEngine::new(Arc::new(MemoryStore::new()), vec![processor.clone()]);
    let shopper = Principal {
        id: "sample".into(), name: "Shopper".into(), tenant: None,
        scopes: vec!["payments:pay".into()], anonymous: false,
    };
    require_payment_scope(&shopper.scopes, "pay")?;
    let usd = MoneyFormat::new("USD", 2, None)?;
    let terms = json!({
        "merchant": "Shop", "action": "checkout:pay", "tool": "buy",
        "items": [{"id":"sliced", "quantity":2, "unit":Money::new(1000, usd.clone())?}],
        "total": Money::new(2000, usd)?, "idempotencyKey":"order-7"
    });
    assert_eq!(engine.pay(&shopper, &terms).await?["result"], "paid");
    assert_eq!(engine.pay(&shopper, &terms).await?["result"], "already-paid");
    assert_eq!(processor.captures(), 1);
    Ok(())
}
```

## Take the example to a gateway

Register the surface before serving traffic. Use a merchant-controlled price resolver. It should return the unit price for the given item and quantity and a revision for the underlying catalog. `CatalogPrice` works for a static list. Your own resolver can enforce stock and quantity breaks. A quote alone never holds inventory. These routes do not infer tax or fulfillment from the item name.

| SDK | Register on the gateway | Resolve prices |
| --- | --- | --- |
| TypeScript | `mountPayments(gateway, options)` | `catalogPrice` or the `price` and `revision` callbacks |
| Python | `mount_payments(gateway, engine=engine, merchant="Shop", price=resolver)` | `catalog_price` or `PriceResolver` |
| .NET | `new PaymentsSurface(engine, "Shop", resolver).Mount(gateway)` | `CatalogPrice` or `IPriceResolver` |
| Go | `payments.MountPayments(g, payments.PaymentsSurface{Engine: engine, Merchant: "Shop", Price: resolver})` | `PriceResolver` |
| Rust | `PaymentsSurface::new(engine, "Shop", resolver).mount(&mut gateway)?` | `Arc<dyn PriceResolver>` |

All paths below are relative to the gateway base path. The authenticated principal must have the exact payment grant. A broad application role does not confer spending authority. `payments:read` also permits a quote. A pay grant alone does not permit a refund or grant receipt lookup.

| Request | Required scope | Intended use |
| --- | --- | --- |
| `GET /payments/quote?item=sliced&quantity=2` | `payments:quote` or `payments:read` | Show a current quote and price revision |
| `POST /payments/pay` | `payments:pay` | Resolve prices again and submit the operation |
| MCP `payments__pay` when enabled | `payments:pay` | Use the same engine and journal as HTTP |
| `GET /payments/receipts/{operationId}` | `payments:read` | Return the caller's receipt, omitting its internal owner field |
| `POST /payments/reconcile` | `payments:read` | Check the provider for an operation owned by this caller |

For a sandbox payment, the JSON request is `{"item":"sliced","quantity":2,"idempotencyKey":"order-7"}`. Use a durable key per logical purchase. Keep the key when the connection fails. If a customer changes the basket, calculate new terms and request fresh approval. Never treat an unknown outcome as permission to issue a second payment.

## Decide what to do after each response

| Pay response | Next action |
| --- | --- |
| `200 paid` or `200 already-paid` | Record the receipt and fulfill once using the merchant's own fulfillment key |
| `202 needs-approval` | Present the approval through the configured reviewer flow, then retry the original terms and key |
| `403 declined` | Stop and explain the denial. Recheck policy, the spending limit and consent before any new attempt |
| `409 needs-reconcile` | Query reconciliation with the original operation ID. Keep the order pending while evidence is missing |
| `502` or a transport failure | Recover by the original idempotency key. Check the provider before accepting any new attempt |

The journal coordinates workers. The processor must also deduplicate by the supplied idempotency key and support status queries. A store transaction cannot make an external capture atomic with your database. Simulate `commit-then-drop` with the sandbox to rehearse a lost confirmation. Also test a definitive failure and a provider that cannot yet locate the charge.

## Recover from an interruption

Follow the last durable state for the original key, including when a client times out.

| Where the interruption happens | What the SDK does | What the caller should do |
| --- | --- | --- |
| Saving terms or reserving a budget before the provider call | The winning worker can return its exact running claim to pending. Conditional writes protect another worker’s decision. The attempt keeps its reservation identifier. | Once storage is healthy, retry with the original identity, key and terms. A consumed approval can require a new decision. |
| During dispatch, or while saving the provider reference or outcome | The engine records an unknown outcome when it can. The budget remains held. A retry requests reconciliation. | Ask the original provider for status using the recorded key. A missing receipt never proves failure. |
| After the journal has recorded success | A later attempt replays the existing outcome. A late cleanup cannot reopen a completed attempt. | Recover the receipt with the same key. Verify the budget settlement if its write was interrupted. |
| Process loss or sustained storage outage | A process cannot guarantee a cleanup write during termination. A record may still say `running`. | Stop automatic retries. Confirm the worker has stopped and check the provider using the original reference or key. Escalate to a trusted operator if the outcome remains uncertain. |

The [payment checks](../connect/payments-conformance.py) simulate a write that fails and a write that commits but loses its acknowledgement. They also hand the next request to an SDK in another language. For a whole-number quantity, `2`, `2.0` and `2e0` select the same purchase. Strings, booleans and fractional quantities are refused.

## Before accepting real payments

1. Set the identity and policy boundary first. Register a reviewer channel if policy can ask for approval. Keep confirmation and processor credentials out of tool arguments, logs and receipts.
2. Configure integer minor units, the currency scale and a network when relevant. Use the SDK parser for decimal text. Reject negative amounts, fractional minor units, mismatched formats and values above the interoperable safe integer limit. Recalculate line totals on the server.
3. Replace the example store with a shared atomic store for the journal, approvals, budgets and receipts. Isolate merchants with store namespaces. Keep the same key space and configuration across workers, including during a rolling deployment.
4. Configure `SpendBudget` limits in the same minor units. Verify both per-operation and per-window limits, simultaneous reservations and expiry. A released reservation frees capacity. A settled one counts against the window. Set an explicit retention policy for transaction records and keep the processor's evidence independently.
5. Implement and qualify a real adapter under your provider's agreement. Exercise duplicate delivery, account changes, worker restarts, stale quotes, partial outages and manual reconciliation before exposing it. The included simulator is a test double. The suite checks behavior against fixtures and local databases. It never authorizes a real payment.

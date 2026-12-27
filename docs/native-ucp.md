# Start with a read-only shopping catalog

If several routes can perform the same purchase or fulfillment, [share an effect claim and test recovery](transactions.md). Each route must still check its own authorization, terms and proof.

**Experimental · UCP 2026-08-25 · Python, Go, .NET and Rust**

A shopper asks how much two sliced loaves cost. With a read-only catalog an assistant can find the sliced variant and see a unit price of $10. The assistant can estimate $20 for two. The merchant can issue a binding total only after it checks quantity, availability, taxes, discounts and fulfillment. This guide starts with the first part. A catalog-only installation has no cart, checkout, order lookup or payment routes.

Each example below builds the dedicated gateway using the package for that language. The Python build runs as ASGI, Go implements `http.Handler`, .NET supplies an ASP.NET Core request delegate and Rust supplies an Axum router. Each handles both UCP transports in-process. For the npm edition and the wire specification links, see [Universal Commerce Protocol](https://bdbrown4.github.io/agentgate/docs/ucp/).

## Mount the two paths together

Route `/.well-known/ucp` and `/ucp/*` to the same handler on the public origin. Preserve the original path, authority, request body and headers. Keep `/mcp` on your ordinary gateway. The shopping tools use a separate `/ucp/mcp` endpoint with their own authentication and instructions. The examples use reserved domains. Substitute an origin you control and a reviewed platform profile before deploying.

The platform helper constructs a reference snapshot with search and lookup enabled for both transports. It is suitable for a local exercise. The host supplies the production snapshots. AgentGate never fetches a URL from a request to decide whether to trust it.

### Python

```python
from agentgate_connect import create_ucp_gateway, ucp_catalog_platform

async def catalog(request):
    query = request.get("query", "").casefold()
    if query and query not in "sliced sourdough loaf":
        return []
    return [{
        "id": "loaf", "title": "Sourdough loaf",
        "variants": [{
            "id": "loaf-sliced", "title": "Sliced sourdough loaf",
            "currency": "USD", "amount": 1000, "available": True,
            "options": [{"name": "Slice", "label": "Sliced"}],
        }],
    }]

app = create_ucp_gateway(
    site="https://shop.example.org",
    platforms={"https://assistant.example.org/.well-known/ucp": ucp_catalog_platform()},
    catalog=catalog,
)
```

Return a list or tuple of matching products. The callback can be synchronous or asynchronous. Use an async handler for cancellable service calls. If you mount through an ASGI framework, route the request with both full paths above intact.

### Go

```go
package shop

import (
    "context"
    "strings"
    "github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func Shopping() (*gateway.UCPGateway, error) {
    return gateway.NewUCPGateway(gateway.UCPOptions{
        Site: "https://shop.example.org",
        Platforms: gateway.Object{
            "https://assistant.example.org/.well-known/ucp": gateway.UCPCatalogPlatform(),
        },
        Catalog: func(ctx context.Context, input gateway.Object) ([]gateway.Object, error) {
            query, _ := input["query"].(string)
            if !strings.Contains("sliced sourdough loaf", strings.ToLower(query)) {
                return []gateway.Object{}, nil
            }
            return []gateway.Object{{
                "id": "loaf", "title": "Sourdough loaf",
                "variants": []gateway.Object{{
                    "id": "loaf-sliced", "title": "Sliced sourdough loaf",
                    "currency": "USD", "amount": 1000, "available": true,
                    "options": []gateway.Object{{"name": "Slice", "label": "Sliced"}},
                }},
            }}, nil
        },
    })
}
```

Register both patterns on your mux. Return an empty slice for zero matches. Pass `ctx` through to the catalog storage call. Keep the original request body readable for the shopping handler.

### .NET

```csharp
using AgentGate.Connect;
using System.Text.Json.Nodes;

var shopping = new UcpGateway("https://shop.example.org",
    new JsonObject {
        ["https://assistant.example.org/.well-known/ucp"] = UcpGateway.CatalogPlatform()
    },
    catalog: (query, token) => {
        token.ThrowIfCancellationRequested();
        if (!"sliced sourdough loaf".Contains(query ?? "", StringComparison.OrdinalIgnoreCase))
            return ValueTask.FromResult(new JsonArray());
        return ValueTask.FromResult(JsonNode.Parse("""
            [{"id":"loaf","title":"Sourdough loaf","variants":[
              {"id":"loaf-sliced","title":"Sliced sourdough loaf","currency":"USD",
               "amount":1000,"available":true,"options":[{"name":"Slice","label":"Sliced"}]}
            ]}]
            """)!.AsArray());
    });
```

Map `shopping.HandleAsync` to the profile and shopping paths. A missing query arrives as `null`. Use the cancellation token in the data access layer. Return fresh JSON or a snapshot the application will leave unchanged during projection.

### Rust

```rust
use agentgate_connect::gateway::{GatewayResult, ucp::*};
use serde_json::json;
use std::sync::Arc;

fn shopping() -> GatewayResult<UcpGateway> {
    create_ucp_gateway(UcpOptions {
        site: "https://shop.example.org".into(),
        platforms: json!({
            "https://assistant.example.org/.well-known/ucp": ucp_catalog_platform()
        }),
        catalog: Some(Arc::new(|query, _cancel| Box::pin(async move {
            if !"sliced sourdough loaf".contains(&query.unwrap_or_default().to_lowercase()) {
                return Ok(json!([]));
            }
            Ok(json!([{
                "id":"loaf","title":"Sourdough loaf",
                "variants":[{
                    "id":"loaf-sliced","title":"Sliced sourdough loaf",
                    "currency":"USD","amount":1000,"available":true,
                    "options":[{"name":"Slice","label":"Sliced"}]
                }]
            }]))
        }))),
        ..Default::default()
    })
}
```

Consume the result with `.router()` for a dedicated server or use `.handle(request)` in your application router. The catalog callback receives an optional search string and a cancellation token.

## Check the result

Read the profile first. The service advertises two transports and the `dev.ucp.shopping.catalog.search` and `dev.ucp.shopping.catalog.lookup` capabilities. In this example `payment_handlers` is empty. The following HTTP example shows the request that reaches the handler. Use a new request ID on each real exchange.

```http
POST /ucp/catalog/search HTTP/1.1
Host: shop.example.org
Content-Type: application/json
UCP-Agent: profile="https://assistant.example.org/.well-known/ucp"
Request-Id: 36da7511-0286-47b0-a3d1-5c08a7703ec0

{"query":"sourdough","pagination":{"limit":5}}
```

Look for `ucp.status=success`, one product and `products[0].variants[0].price.amount=1000`. The MCP client lists and calls `search_catalog` on `/ucp/mcp` with these arguments.

```json
{
  "meta": {"ucp-agent": {"profile": "https://assistant.example.org/.well-known/ucp"}},
  "catalog": {"query": "sourdough", "pagination": {"limit": 5}}
}
```

Use `structuredContent` for the negotiated response. If you also supply UCP headers, they must agree with the metadata. MCP calls need a JSON-RPC request ID. The shopping binding closes initialized sessions so another worker can handle the next request. The gateway refuses batches, duplicate JSON members, compressed bodies and requests above 256 KiB.

The host ranks results. It receives the trimmed query alone and returns a complete public snapshot for requests without a query. The gateway filters categories, checks the price range and projects public fields explicitly. Product and variant IDs are unique across the snapshot. Prices are nonnegative integers in minor currency units. All variants of a product share one currency. Search starts with ten products and caps pages at fifty. Batch lookup accepts at most fifty IDs. Variant detail resolves exact IDs first and relaxes less important selections if the requested combination does not exist. Product data is bounded to 4 MiB per response. Follow the returned cursor when more results remain.

## Expand the contract deliberately

| MCP operation | REST path and method | Merchant responsibility |
| --- | --- | --- |
| `search_catalog` | `POST /ucp/catalog/search` | Rank products. |
| `lookup_catalog` | `POST /ucp/catalog/lookup` | Supply product and variant IDs. |
| `get_product` | `POST /ucp/catalog/product` | Describe options and stock for each variant. |
| `create_cart` | `POST /ucp/carts` | Price a new basket and establish ownership. |
| `get_cart`, `update_cart` | `GET`, `PUT /ucp/carts/{id}` | Authorize the owner and recalculate changes. |
| `cancel_cart` | `POST /ucp/carts/{id}/cancel` | Cancel once. |
| `create_checkout` | `POST /ucp/checkout-sessions` | Validate items or load the owned cart. |
| `get_checkout`, `update_checkout` | `GET`, `PUT /ucp/checkout-sessions/{id}` | Return or revise the current terms. |
| `complete_checkout` | `POST /ucp/checkout-sessions/{id}/complete` | Atomically verify consent and current terms, then commit. |
| `cancel_checkout` | `POST /ucp/checkout-sessions/{id}/cancel` | Return a canceled checkout. |
| `get_order` | `GET /ucp/orders/{id}` | Verify ownership and return public fulfillment details. |

A cart-transfer deployment supplies only `create_cart` and returns an HTTPS `continue_url` on the merchant origin. A persistent cart supplies all four operations. Checkout requires all five operations, an approval callback and an execute-once journal. Order lookup can be deployed separately.

The [conformance merchant](https://github.com/bdbrown4/agentgate/blob/main/connect/ucp-conformance.py) shows the same operations in [Python](https://github.com/bdbrown4/agentgate/blob/main/connect/clients/python/fixture_ucp.py), [Go](https://github.com/bdbrown4/agentgate/blob/main/connect/clients/go/ucp.go), [.NET](https://github.com/bdbrown4/agentgate/blob/main/connect/clients/dotnet/Shopping.cs) and [Rust](https://github.com/bdbrown4/agentgate/blob/main/connect/clients/rust/src/ucp.rs). These are test doubles. They use a fixed caller, local records and simulated consent. Replace all three before use with a real customer.

## What the merchant must implement

1. **Authorize every operation.** Check a credential against the original method, destination, headers and signed bytes. Confirm the principal may perform the requested action on every referenced resource. The platform name only selects capabilities. A cart-to-checkout conversion passes the stored cart ID and discards overlapping buyer, context and line items from the normalized input. The authorizer still sees the original bytes.
2. **Own the replay journal.** Mutations require a UUID `Idempotency-Key` or `meta.idempotency-key`. Persist the key with its platform and verified principal. The SDK also supplies a fingerprint over the operation, resource, key and normalized body. Atomically reject reuse with different terms, replay completed results and reconcile uncertain outcomes before issuing another write. No credential, signed bytes or raw payment instrument belongs in the journal key. Store sensitive results using the application's access and retention controls.
3. **Bind consent to one proposal.** Before completion, the library reads the current checkout, requires `ready_for_complete` and checks expiry. The approval hook should verify the principal, terms and payment instrument. Altering terms during the check fails the request. The completion handler receives the approved snapshot. Check it again atomically when committing, since stock or price may have changed.
4. **Return only public merchant data.** Supply one nonnegative grand total, unique line IDs and a coherent checkout status. The library validates fresh and replayed data, including handoff URLs, payment references and fulfillment quantities. Treat the built-in private-field checks as a second check. Build a dedicated public result at the source.
5. **Keep settlement separate.** Negotiation selects public merchant handler descriptors shared with the pinned platform. Processor secrets stay server-side. This adapter does not enroll a merchant with an external shopping platform, issue payment credentials or process money by itself.

## Diagnose a failure

A missing product is a UCP application outcome and can arrive over HTTP 200 with `ucp.status=error`. Inspect the response envelope. An unknown platform gets 403. Incompatible capabilities or revision get 400. Unapproved completion gets 403 and a checkout that is expired or unready gets 409. Unexpected host faults are masked. Emit an intentional public `UcpError` only for a message the customer should see. On MCP, inspect JSON-RPC `error.data` for the UCP envelope after a negotiated tool call fails. Schema and transport rejections can occur earlier.

Run [Doctor](https://bdbrown4.github.io/agentgate/docs/native-doctor/) to check published profile metadata. It never invokes a merchant operation during a site check. Use a disposable merchant and provider sandbox for end-to-end transaction tests.

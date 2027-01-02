# AgentGate Connect for Go

Host a public [AgentGate](https://github.com/bdbrown4/agentgate) gateway as an `http.Handler` with Go 1.26+. The module `github.com/bdbrown4/agentgate/sdks/go` includes an independent Go Doctor and an optional private service built on the MCP Go SDK. The executables run without Node.

**Go SDK 1.4.1** includes the public gateway, private connector and Doctor. Each SDK has its own release cycle. Compare the five implementations in the [SDK reference](https://bdbrown4.github.io/agentgate/docs/language-reference/). Check the [compatibility guide](https://bdbrown4.github.io/agentgate/docs/compatibility/) for protocol support. Payment adapters remain experimental.

Use `contract.RunReadOnly` to [check one read-only operation](https://bdbrown4.github.io/agentgate/docs/contract-testing/) over MCP, WebMCP and A2A. In an isolated fixture, supply an independent state observer and a browser driver. The test checks the same expected result on each route and stops if monitored state changes.

Use `transactions.NewJournal` to [share one approved purchase across routes](https://bdbrown4.github.io/agentgate/docs/transactions/). In a disposable fixture, `contract.RunTransaction` checks the receipt and independently observed effects after concurrent attempts, a lost reply or cancellation. A durable store and a provider lookup are required for recovery across workers.

Use `doctor.AssessSearchQuality` or `agentgate-doctor-go --search-quality menu.json --json` to [check search quality](https://bdbrown4.github.io/agentgate/docs/search-quality/). Score recorded results offline, including missing IDs, unexpected matches, duplicate hits and first-match rank. Only reviewed local stdio cases can execute a search tool.

## Use this version

Add the [Go gateway](https://pkg.go.dev/github.com/bdbrown4/agentgate/sdks/go/gateway) in a project with a `go.mod` file. The second command installs the optional Doctor CLI.

```sh
go get github.com/bdbrown4/agentgate/sdks/go/gateway@v1.4.1
go install github.com/bdbrown4/agentgate/sdks/go/cmd/agentgate-doctor-go@v1.4.1
```

The module lives in a subdirectory, so its repository tag is `sdks/go/v1.4.1`. To run from source, change to `sdks/go` and run `go run ./cmd/agentgate-doctor-go --version`. To use this checkout from another Go project, follow the [local module replacement instructions](https://bdbrown4.github.io/agentgate/docs/native-go/).

## Serve a public gateway

Import `github.com/bdbrown4/agentgate/sdks/go/gateway` and construct a `*gateway.Gateway` with `gateway.New`. Register `gateway.Tool` values before serving requests. The [Go walkthrough](https://bdbrown4.github.io/agentgate/docs/native-go/) includes local module replacement, server timeouts, request contexts and an HTTP server. Look under `state` for memory, SQLite, PostgreSQL and Redis adapters.

Try the [complete bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/go/examples/gateway/main.go) on loopback. The example has one public tool, `quote_cart`, and one private inventory tool, `stock`. Two sliced loaves cost $20. The quote uses fixed data and takes no payment.

From the root of an [AgentGate checkout](https://github.com/bdbrown4/agentgate) run these steps in a POSIX shell with OpenSSL. Use the Go module directory in both terminals. Use a fresh reader key for the example.

```sh
cd sdks/go
go mod download
export PORT=8000
export AGENTGATE_PREVIEW_TOKEN="$(openssl rand -hex 32)"
go run ./examples/gateway
```

In another terminal in `sdks/go`, inspect the gateway and then call the local quote yourself.

```sh
go run ./cmd/agentgate-doctor-go doctor http://127.0.0.1:8000 --front-door --domain-root --expect-tools quote_cart --json
curl -sS http://127.0.0.1:8000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"quote_cart","arguments":{"quantity":2,"sliced":true}}}'
```

Look for `toolCalls` equal to `0` in Doctor and `result.structuredContent.totalCents` equal to `2000` in the curl response. To inspect the private inventory tool, run Doctor again with `--bearer-env AGENTGATE_PREVIEW_TOKEN` in a shell with the same key. The example keeps this variable name for compatibility. Stop the application with Ctrl+C and clear the temporary variables. The [five-language guide](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote) includes PowerShell setup.

## Native Doctor

From `sdks/go`, run `go run ./cmd/agentgate-doctor-go https://shop.example --front-door` with an origin you operate. The `doctor` subpackage works independently of the gateway and the Node CLI.

```go
import (
    "context"
    "github.com/bdbrown4/agentgate/sdks/go/doctor"
)

func inspect(ctx context.Context, home string) (*doctor.Report, error) {
    return doctor.Check(ctx, home, doctor.SiteOptions{
        Options: doctor.Options{ExpectTools: []string{"quote_cart"}},
        DomainRoot: true,
    })
}
```

Check the returned error for invalid options, then `report.OK` and `report.Incomplete` for inspection results. Use `doctor.CheckStdio(ctx, []string{"./server"}, doctor.StdioOptions{})` only with a trusted executable. It lists tools without invoking them. See the [native Doctor guide](https://bdbrown4.github.io/agentgate/docs/native-doctor/) for explicit functional cases and the report format.

The executable `agentgate-doctor-go` also supports `init`, `check`, `simulate` and `serve` for [portable JSON projects](https://bdbrown4.github.io/agentgate/docs/native-cli/), `connect` for separate services and `baseline` for comparing the contract a caller can see. Use `--help` for the full list. The [release review guide](https://bdbrown4.github.io/agentgate/docs/release-review/) explains why policy reports and baselines stay private.

## Optional private MCP service

The module root hosts private tools with the [MCP Go SDK](https://github.com/modelcontextprotocol/go-sdk). Import it as `connect` when a separate gateway owns the public endpoint. The following excerpt belongs inside a Go package.

```go
import (
    "context"
    "errors"
    "net/http"

    connect "github.com/bdbrown4/agentgate/sdks/go"
)

type Basket struct { Quantity int `json:"quantity"` }
type Quote struct { TotalCents int `json:"totalCents"` }

func run() error {
    s, err := connect.New("bakery", "AGENTGATE_BAKERY_TOKEN")
    if err != nil { return err }
    err = connect.AddTool(s, "price", "Quote one to twelve loaves.",
        connect.Policy{Public: true, ReadOnly: true},
        func(ctx context.Context, b Basket) (Quote, error) {
            if b.Quantity < 1 || b.Quantity > 12 {
                return Quote{}, errors.New("expected 1 to 12 loaves")
            }
            return Quote{b.Quantity * 1000}, nil
        })
    if err != nil { return err }
    handler, err := s.Handler()
    if err != nil { return err }
    mux := http.NewServeMux()
    mux.Handle("/mcp", handler)
    return http.ListenAndServe("127.0.0.1:8001", mux)
}
```

From `sdks/go`, run `go test ./...`. Use `go run ./examples/bakery --source 8001` to export the source for review. Set a fresh random service token in the environment and run `go run ./examples/bakery 8001`.

Use a struct or string-keyed map for both the input and output. Each tool requires `Public: true` or `Scopes: []string{"inventory:read"}`. Exporting `Source(port)` or creating a `Handler()` closes registration. The private service token permits all tools. Keep the listener on loopback and issue separate gateway credentials to clients. Replace the reviewed source and restart the gateway whenever policy changes.

Use `AddToolWithInputSchema` when the type alone cannot describe the contract. The [bakery example](https://github.com/bdbrown4/agentgate/blob/main/sdks/go/examples/bakery/main.go) starts from `jsonschema.For[Basket](nil)` and adds quantity bounds. Use an object schema matching your input type. Both registration methods require an explicit policy.

See [Connect configuration](https://bdbrown4.github.io/agentgate/docs/connect/) for the gateway and client keys. For the [full private bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/go/examples/bakery/main.go) the gateway namespace changes `quote_cart` to `bakery__quote_cart`. Keep separate credentials for callers and backend services.

## Experimental payments

The Go payment methods run inside your application. A host supplies the payment provider, an authorization policy, and durable state. The sandbox records simulated captures in memory and never moves funds. Set `AGENTGATE_ALLOW_SANDBOX=1` only in an isolated test process. The production environment guard remains active when `NODE_ENV=production`. Keep explicit production overrides off.

The simple payment surface calls `Price(ctx, item, quantity)` for the **exact total in minor units**. A static catalog with a unit price of 125 cents should return 250 cents for two. Each total must match the price of one multiplied by quantity, in the identical money format. Use a merchant checkout flow for volume discounts or variable fees. Return a `payments.PriceError` only when its text is safe to show a shopper. Unexpected resolver failures produce a generic server error.

### Signed mandates

Go verifies **AgentGate’s experimental flat AP2 profile**. It accepts a merchant-signed checkout JWT, separately presented checkout and payment SD-JWTs and optional ordered arrays of open mandates. Nested `delegate_payload` and combined `open~~closed` presentations from the broader AP2 v0.2 specification are unsupported. Configure the signing authorities separately in `payments.AP2Options`.

| Field | Authority |
| --- | --- |
| `TrustedMerchantKeys` | The shop signs the checkout itself. Supply these keys explicitly. |
| `TrustedCheckoutKeys` | The wallet signs the checkout mandate. |
| `TrustedPaymentKeys` | The payment mandate issuer. When omitted, the checkout mandate issuer is trusted for payment mandates too. |
| `ReceiptKey` | The local private key used to sign verification receipts. Keep it on the server. |

Prefer `VerifyPair` so both mandates are checked against one exact basket and amount. If you verify the two steps separately, pass `openCheckoutHashes` directly from the verified checkout to `VerifyPaymentMandate`. A payment reference binds to one of those open presentations. Never copy hashes from untrusted input. Each delegation requires the parent digest, the previous holder’s signature, and a final holder proof. Only unused elements inside permitted item or payee lists can remain undisclosed in an open mandate.

`PaymentsEngine.Pay` claims signed consent once across workers. An uncertain provider response keeps that claim. Reconcile against the original provider before trying another payment. Use `PaymentsEngine.StaleRunningAfter` to set the recovery threshold above your longest legitimate dispatch. The default is 15 minutes. Reconciliation does not send another charge. A confirmed capture is counted in the current budget window even when the original hold has expired.

### Merchant checkout

For ACP, configure a supported ISO 4217 currency on `ACPMerchantHost`. Supply prices in that currency’s minor units. For example, an amount of 500 means 500 JPY, 5.00 USD, or 0.500 KWD. A checkout permits up to 500 cart lines and 1 MiB of serialized session data.

Use `TotalsWithFulfillment` when you offer more than one delivery option. The callback receives the priced cart lines and validated choices, including each option ID, type and selected item IDs. Price the chosen services there. A changed selection or total advances the checkout revision. A single default can continue to use `Totals`.

Send the payment token in `payment_data.instrument.credential.token`. Older callers can submit `payment_data.token` alone. A conflicting pair is rejected. A pending approval returns HTTP 202 with its URL in `Location` and the checkout message. An uncertain outcome returns HTTP 409 with the operation ID in the message. A new HTTP idempotency key never authorizes a second dispatch for an unresolved payment.

The checkout uses a renewable 30-second request lease and a separate session lease. Keep the merchant’s token redemption and order creation idempotent by session and operation. A paid session awaiting recovery stays available for at least 24 hours after its last update, even if the normal checkout lifetime is shorter. After a captured payment, the server allows 30 seconds for redemption and order creation when the shopper disconnects. Reconciliation can close a refunded checkout without creating an order.

### Upgrading shared state

**Stop all 3.12.2 workers sharing a journal or payment store before starting this release.** Drain requests and reconcile uncertain operations first. Mixed workers can claim the same operation twice. Use one consistent store and the same budget settings on every new worker. Set the payment method’s `Idempotent()` result to true only when the provider actually deduplicates dispatches by key.

## Next steps

- [Tools and parsers](https://bdbrown4.github.io/agentgate/docs/native-tools/) and [identity and approvals](https://bdbrown4.github.io/agentgate/docs/native-identity/)
- [Discovery, WebMCP and Markdown](https://bdbrown4.github.io/agentgate/docs/native-discovery/)
- [Federation](https://bdbrown4.github.io/agentgate/docs/native-federation/) and [OpenAPI import](https://bdbrown4.github.io/agentgate/docs/native-openapi/)
- [UCP shopping](https://bdbrown4.github.io/agentgate/docs/native-ucp/) and [experimental payments](https://bdbrown4.github.io/agentgate/docs/native-payments/)

[MIT license](https://github.com/bdbrown4/agentgate/blob/main/LICENSE)

## MCP connection analytics

Use [`gateway.NewMCPAnalytics`](https://bdbrown4.github.io/agentgate/docs/mcp-analytics/) to
count discovery, initialization, tool lists and tool calls. Send increments
to your application's logger or inspect hourly totals in memory. The
gateway separates successful calls, errors, pending approvals and
cancellations. This feature is off by default. The SDK sends no telemetry
to an external service.

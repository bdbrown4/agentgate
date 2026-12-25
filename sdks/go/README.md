# AgentGate Connect for Go

Host a public [AgentGate](https://github.com/bdbrown4/agentgate) gateway as an `http.Handler` with Go 1.26+. The module `github.com/bdbrown4/agentgate/sdks/go` includes an independent Go Doctor and an optional private service built on the MCP Go SDK. The executables run without Node.

This is a **0.1.0 preview**. Pin the checkout or candidate you review. The [SDK comparison](https://bdbrown4.github.io/agentgate/docs/language-reference/) maps the TypeScript APIs to their Go counterparts.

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

Look for `toolCalls` equal to `0` in Doctor and `result.structuredContent.totalCents` equal to `2000` in the curl response. Add `--bearer-env AGENTGATE_PREVIEW_TOKEN` in a shell with the same key to include `stock` in the inspection. Stop the application with Ctrl+C and clear the temporary variables. The [five-language guide](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote) includes PowerShell setup.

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

## Next steps

- [Tools and parsers](https://bdbrown4.github.io/agentgate/docs/native-tools/) and [identity and approvals](https://bdbrown4.github.io/agentgate/docs/native-identity/)
- [Discovery, WebMCP and Markdown](https://bdbrown4.github.io/agentgate/docs/native-discovery/)
- [Federation](https://bdbrown4.github.io/agentgate/docs/native-federation/) and [OpenAPI import](https://bdbrown4.github.io/agentgate/docs/native-openapi/)
- [UCP shopping](https://bdbrown4.github.io/agentgate/docs/native-ucp/) and [experimental payments](https://bdbrown4.github.io/agentgate/docs/native-payments/)

[MIT license](https://github.com/bdbrown4/agentgate/blob/main/LICENSE)

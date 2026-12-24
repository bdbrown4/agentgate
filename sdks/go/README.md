# AgentGate Connect for Go

Add typed Go handlers to a private `net/http` service using the [official MCP Go SDK](https://github.com/modelcontextprotocol/go-sdk). The public [AgentGate gateway](https://bdbrown4.github.io/agentgate/docs/connect/) advertises the tools, checks each caller's permissions and forwards selected requests.

The preview module is `github.com/bdbrown4/agentgate/sdks/go`. Import it as `connect`. Go 1.26 or later is required.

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

From this directory, run `go test ./...`. Use `go run ./examples/bakery --source 8001` to export the source for review. Set a fresh random service token in the environment and run `go run ./examples/bakery 8001`.

Use a struct or string-keyed map for both the input and output. Each tool requires `Public: true` or `Scopes: []string{"inventory:read"}`. Exporting `Source(port)` or creating a `Handler()` closes registration. The private service token permits all tools. Keep the listener on loopback and issue separate gateway credentials to clients. Replace the reviewed source and restart the gateway whenever policy changes.

Use `AddToolWithInputSchema` when the type alone cannot describe the contract. The [bakery example](https://github.com/bdbrown4/agentgate/blob/main/sdks/go/examples/bakery/main.go) starts from `jsonschema.For[Basket](nil)` and adds quantity bounds. Use an object schema matching your input type. Both registration methods require an explicit policy.

## Native Doctor

From this directory, run `go run ./cmd/agentgate-doctor-go https://shop.example --front-door` with an origin you operate. The `doctor` subpackage works independently of the gateway and the Node CLI.

```go
import (
    "context"
    "github.com/bdbrown4/agentgate/sdks/go/doctor"
)

func inspect(ctx context.Context, home string) (*doctor.Report, error) {
    return doctor.Check(ctx, home, doctor.SiteOptions{
        Options: doctor.Options{ExpectTools: []string{"bakery__quote_cart"}},
        DomainRoot: true,
    })
}
```

Check the returned error for invalid options, then `report.OK` and `report.Incomplete` for inspection results. Use `doctor.CheckStdio(ctx, []string{"./server"}, doctor.StdioOptions{})` only with a trusted executable. It lists tools without invoking them. See the [native Doctor guide](https://bdbrown4.github.io/agentgate/docs/native-doctor/) for explicit functional cases and the report format.

[Complete example with server timeouts](examples/bakery/main.go) · [Gateway setup](https://bdbrown4.github.io/agentgate/docs/connect/) · MIT

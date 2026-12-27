# Go and net/http

Use the native gateway as an ordinary `http.Handler`. Register tools during startup and pass the handler to a server or mux. Both the gateway and the Doctor library are Go packages and work without Node.js.

The example prices two sliced loaves at $10 each. It binds only to `127.0.0.1`, stores no orders and contacts no external service. Run one example at a time. The only active business tool is `quote_cart`. Its price is fixed in the handler, so a caller cannot supply a different price.

Use `contract.RunReadOnly` to [check one read-only operation](contract-testing.md) over MCP, WebMCP and A2A. In an isolated fixture, supply an independent state observer and a browser driver. The test checks the same expected result on each route and stops if monitored state changes.

Use `transactions.NewJournal` to [share one approved purchase across routes](transactions.md). In a disposable fixture, `contract.RunTransaction` checks the receipt and independently observed effects after concurrent attempts, a lost reply or cancellation. A durable store and a provider lookup are required for recovery across workers.

## Install the SDK

Use Go 1.26 or newer. Install the [versioned module](https://pkg.go.dev/github.com/bdbrown4/agentgate/sdks/go) in a new application.

```sh
mkdir go-bakery
cd go-bakery
go mod init example.com/bakery
go get github.com/bdbrown4/agentgate/sdks/go/gateway@v1.3.0
```

The root package implements private connectors. Import the `gateway` subpackage to own the HTTP routes directly.

## Register the tool

Save the following file as `main.go`. The quantity is a required integer between 1 and 12. An omitted `sliced` value means false. Additional properties are rejected. `readOnlyHint` describes the operation to clients. The explicit public setting controls access.

```go
package main

import (
    "fmt"
    "log"
    "net/http"
    "os"
    "strconv"
    "time"

    "github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func main() {
    port := os.Getenv("PORT")
    if port == "" {
        port = "8010"
    }
    number, err := strconv.ParseUint(port, 10, 16)
    if err != nil || number == 0 {
        log.Fatal("PORT must be between 1 and 65535")
    }
    addr := fmt.Sprintf("127.0.0.1:%d", number)
    g, err := gateway.New(gateway.Options{
        Name: "Example Bakery", URL: "http://" + addr, Disabled: []string{"a2a"},
    })
    if err != nil {
        log.Fatal(err)
    }
    type Object = gateway.Object
    err = g.Tool(gateway.Tool{
        Name: "quote_cart", Public: true,
        Description: "Price a pickup order without reserving stock.",
        Annotations: Object{"readOnlyHint": true, "destructiveHint": false},
        InputSchema: Object{
            "type": "object", "required": []string{"quantity"},
            "additionalProperties": false,
            "properties": Object{
                "quantity": Object{"type": "integer", "minimum": 1, "maximum": 12},
                "sliced": Object{"type": "boolean"},
            },
        },
        Handle: func(call *gateway.Call, args Object) (Object, error) {
            cents := int(args["quantity"].(float64)) * 1000
            sliced, _ := args["sliced"].(bool)
            return Object{
                "content": []Object{{
                    "type": "text", "text": fmt.Sprintf("Estimated total $%d.00.", cents/100),
                }},
                "structuredContent": Object{
                    "totalCents": cents, "currency": "USD", "sliced": sliced,
                },
            }, nil
        },
    })
    if err != nil {
        log.Fatal(err)
    }
    page := gateway.Page{Absolute: true}
    head, err := g.HeadTags(page)
    if err != nil {
        log.Fatal(err)
    }
    notice, err := g.AgentNotice(gateway.NoticeOptions{Page: page})
    if err != nil {
        log.Fatal(err)
    }
    home := func(w http.ResponseWriter, r *http.Request, p gateway.Principal) {
        if err := g.DiscoveryHeaders(w.Header(), page); err != nil {
            http.Error(w, "Discovery unavailable", http.StatusInternalServerError)
            return
        }
        w.Header().Set("Content-Type", "text/html; charset=utf-8")
        fmt.Fprintf(w, "<!doctype html><html><head>%s</head><body>"+
            "<h1>Example Bakery</h1><p>Connect at <a href='/mcp'>http://%s/mcp</a></p>"+
            "<a href='/.well-known/mcp-server-card.json'>MCP tool card</a>"+
            "%s</body></html>", head, addr, notice)
    }
    for _, method := range []string{http.MethodGet, http.MethodHead} {
        if err := g.Route(method, "/", false, home); err != nil {
            log.Fatal(err)
        }
    }
    server := &http.Server{Addr: addr, Handler: g, ReadHeaderTimeout: 5 * time.Second}
    log.Fatal(server.ListenAndServe())
}
```

The standard JSON decoder represents a number in the argument map as `float64`. The schema already restricted this number to a small integer. Convert it once and use integer arithmetic for the amount. The optional boolean defaults to the Go zero value. Return an error from a failed handler. The gateway writes the protocol response.

### Access and discovery

Choose `Public: true` or a nonempty `Scopes: []string{"stock:read"}` on each `gateway.Tool`. Scoped tools need a configured identity source. Set `RequiresApproval: true` only with an approval service in `gateway.Options.Approvals`. `TimeoutMS` defaults to 30,000 milliseconds when zero. To restrict a resource or prompt, set its `Scopes` field too. Leaving that field empty allows anyone who can reach the authenticated or public endpoint to read it.

`HeadTags` and `AgentNotice` can fail. Generate static markup before listening so a bad rewrite stops startup. The handler merges `Link` headers into the response for both GET and HEAD. Always check the `DiscoveryHeaders` error before writing the body.

For [payment budgets](native-payments.md), use `PerOperation`, `PerWindow` and `WindowSeconds` on `payments.SpendLimit`. In JSON those keys are `perOperation`, `perWindow` and `windowSeconds`. A nil cap leaves that amount unrestricted. A pointer to zero blocks positive amounts. Omit unset fields because explicit nulls fail decoding. When reading configuration, call `DisallowUnknownFields()` on your `json.Decoder` and handle any decoding errors before enabling payments.

## Start the server

From `go-bakery` run the following after saving `main.go`.

```sh
go fmt ./...
go mod tidy
go run .
```

Leave the server running. In a second terminal, open the catalog at `http://127.0.0.1:8010/.well-known/ai-catalog.json` and the connection card at `http://127.0.0.1:8010/mcp/server-card`. The card advertises `http://127.0.0.1:8010/mcp`. The example leaves A2A disabled until you have an agent skill to expose. If `PORT` is set, substitute its value for `8010` throughout.

## Quote a cart

Save this request as `quote.json` in your second terminal's working directory.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "quote_cart",
    "arguments": { "quantity": 2, "sliced": true }
  }
}
```

```sh
curl -sS -H "Content-Type: application/json" -H "Accept: application/json" --data-binary "@quote.json" http://127.0.0.1:8010/mcp
```

On Windows PowerShell, use `curl.exe`. The response has `result.structuredContent.totalCents = 2000`, `currency = "USD"` and `sliced = true`. Try a quantity of `13` or `"2"`. Both give JSON-RPC error `-32602` before the price function runs. This example sends a single request to a gateway that accepts stateless requests. A general MCP client should negotiate the revision and respect any session ID it receives.

## Inspect with Go Doctor

Open another terminal. This command runs the same module release as the gateway.

```sh
go run github.com/bdbrown4/agentgate/sdks/go/cmd/agentgate-doctor-go@v1.3.0 http://127.0.0.1:8010 --disable a2a --expect-tools quote_cart --json
```

A compiled command is named `agentgate-doctor-go`. The library entry point is `doctor.Check(ctx, url, options)` in the `doctor` subpackage. Handle the returned Go error before reading the report.

Look for exit code `0`, `assessments.connection.outcome` equal to `"ready"` and `toolCalls` equal to `0`. Doctor follows discovery and lists the tool. The preceding curl request is what runs the quote. The home page includes generated head tags, a visible endpoint and links to the catalog and tool card so a reader can find them without JavaScript.

Use the full bakery example below to add negotiated Markdown, guides, a scoped stock tool and an A2A skill. Stop this server with Ctrl+C when finished.

## Mount it in an existing application

- A `*gateway.Gateway` implements `http.Handler`. Register it on a mux under a retained prefix with `gateway.Options.BasePath` set to the same value. If you own the dispatcher, test `g.MatchesPath` before delegating.
- Check startup errors from `gateway.New` and every registration. Keep a single configured instance across requests. Protect any mutable values captured by handlers from concurrent access.
- Pass `call.Context` to downstream queries. Use `call.Principal` to check record ownership. A cancelled request must never be treated as proof that a write did not commit.
- In a long-running host, register `server.RegisterOnShutdown(g.MCP.Shutdown)` to close MCP sessions when you call `server.Shutdown(ctx)`. Close application-owned SQL and Redis clients after draining. A deployment with multiple processes should use a shared state adapter for approvals and session-independent state.

[The full Go example](../sdks/go/examples/gateway/main.go) adds an API-key-protected stock tool, A2A, custom HTTP routes, guides and browser assets. It uses `PORT` with a default of `8000`.

The separate [Connect command](connect.md) serves HTTP on `127.0.0.1` by default. Without `--port`, it uses a nonstandard port from `site.url` or falls back to `3000`. For example, `https://shop.example:8443` selects `8443`. Both `https://shop.example:443` and `http://127.0.0.1:80` select `3000`. Terminate public HTTPS at the reverse proxy.

For deeper configuration, see [identity and limits](native-identity.md), [parsers, hooks and timeouts](native-tools.md), [site discovery](native-discovery.md) and the [SDK comparison](language-reference.md). The [private service option](connect.md) is useful when a separate process owns your public routes.

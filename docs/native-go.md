# Go and net/http

Use the native gateway as an ordinary `http.Handler`. Register tools during startup and pass the handler to a server or mux. Both the gateway and the Doctor library are Go packages and work without Node.js.

The example prices two sliced loaves at $10 each. It binds only to `127.0.0.1`, stores no orders and contacts no external service. Run one example at a time. The only active business tool is `quote_cart`. Its price is fixed in the handler, so a caller cannot supply a different price.

## Set up the preview

Use Go 1.26 or newer. Use a checkout of the [AgentGate repository](https://github.com/bdbrown4/agentgate). The commands below use the reviewed source tree while registry publication is pending. Start in the repository root.

Create a consumer module alongside the SDKs. The local replacement points to the preview checkout. The version number in `go.mod` is local to this example.

```sh
mkdir go-bakery
cd go-bakery
go mod init example.com/bakery
go mod edit -require=github.com/bdbrown4/agentgate/sdks/go@v0.1.0
go mod edit -replace=github.com/bdbrown4/agentgate/sdks/go=../sdks/go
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
    notice, err := g.AgentNotice(gateway.NoticeOptions{Page: page})
    if err != nil {
        log.Fatal(err)
    }
    err = g.Route("GET", "/", false, func(w http.ResponseWriter, r *http.Request, p gateway.Principal) {
        w.Header().Set("Content-Type", "text/html; charset=utf-8")
        fmt.Fprintf(w, "<!doctype html><html><head>%s</head><body>"+
            "<h1>Example Bakery</h1><p>Connect at <a href='/mcp'>http://%s/mcp</a></p>"+
            "<a href='/.well-known/mcp-server-card.json'>MCP tool card</a>"+
            "%s</body></html>", g.HeadTags(page), addr, notice)
    })
    if err != nil {
        log.Fatal(err)
    }
    server := &http.Server{Addr: addr, Handler: g, ReadHeaderTimeout: 5 * time.Second}
    log.Fatal(server.ListenAndServe())
}
```

The standard JSON decoder represents a number in the argument map as `float64`. The schema already restricted this number to a small integer. Convert it once and use integer arithmetic for the amount. The optional boolean defaults to the Go zero value. Return an error from a failed handler. The gateway writes the protocol response.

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

Open a second terminal in the repository's `sdks/go` directory.

```sh
go run ./cmd/agentgate-doctor-go http://127.0.0.1:8010 --disable a2a --expect-tools quote_cart --json
```

A compiled command is named `agentgate-doctor-go`. The library entry point is `doctor.Check(ctx, url, options)` in the `doctor` subpackage. Handle the returned Go error before reading the report.

Look for exit code `0`, `assessments.connection.outcome` equal to `"ready"` and `toolCalls` equal to `0`. Doctor follows discovery and lists the tool. The preceding curl request is what runs the quote. The home page includes generated head tags, a visible endpoint and links to the catalog and tool card so a reader can find them without JavaScript.

Use the full bakery example below to add negotiated Markdown, guides, a scoped stock tool and an A2A skill. Stop this server with Ctrl+C when finished.

## Mount it in an existing application

- A `*gateway.Gateway` implements `http.Handler`. Register it on a mux under a retained prefix with `gateway.Options.BasePath` set to the same value. If you own the dispatcher, test `g.MatchesPath` before delegating.
- Check startup errors from `gateway.New` and every registration. Keep a single configured instance across requests. Protect any mutable values captured by handlers from concurrent access.
- Pass `call.Context` to downstream queries. Use `call.Principal` to check record ownership. A cancelled request must never be treated as proof that a write did not commit.
- Close application-owned SQL and Redis clients during shutdown. A deployment with multiple processes should use a shared state adapter for approvals and session-independent state. Gracefully stop the HTTP server to give active calls time to complete.

[The full Go example](../sdks/go/examples/gateway/main.go) adds an API-key-protected stock tool, A2A, custom HTTP routes, guides and browser assets.

For deeper configuration, see [identity and limits](native-identity.md), [parsers, hooks and timeouts](native-tools.md), [site discovery](native-discovery.md) and the [SDK comparison](language-reference.md). The [private service option](connect.md) is useful when a separate process owns your public routes.

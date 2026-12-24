# Expose one catalog operation from an existing HTTP API

A store already serves `GET /menu/{id}`. The goal is to let an assistant call `lookup` while keeping the rest of the API private. Each example builds a public gateway in the application process, imports one operation and exports its MCP connection card as a local registry manifest. No example contacts the upstream or submits a listing.

Use [TypeScript OpenAPI import](https://bdbrown4.github.io/agentgate/docs/openapi/) for the npm version. The four native packages are previews. This guide assumes you have installed the matching library and explains the separate CLI where needed.

## Choose the boundary

There are three distinct addresses.

| Address | Who uses it |
| --- | --- |
| `https://inventory.example.org/v1` | The gateway calls this host when an authorized request reaches the imported tool. |
| `https://store.example.org/agents-api/mcp` | An MCP client calls the store. |
| `https://store.example.org/agents-api/mcp/server-card` | A reader fetches public connection metadata for the store. |

Replace the example origins with origins you control before serving requests. Keep the full path table in the document, including operations you exclude. For example, a literal `/menu/summary` has precedence over `/menu/{id}`. Even when the filter excludes the summary, the importer needs to know that path exists. It rejects `id=summary` on `lookup` before resolving a service credential.

Each adapter accepts an already parsed document. Keep the source under review with your application. If you accept YAML, choose a parser with safe data loading enabled and pass the parsed mapping or the language's parser callback. The SDK never downloads an external reference. The example uses the same local version `1.0.0` in all four cards. This is the version of your published server contract.

## Python

```python
from agentgate_connect import AgentGateway, build_registry_manifest, import_openapi_tools
from agentgate_connect.discovery import build_mcp_server_card

doc = {
    "openapi": "3.1.0",
    "paths": {
        "/menu/{id}": {"get": {"operationId": "lookup", "parameters": [
            {"in": "path", "name": "id", "required": True, "schema": {"type": "string"}}
        ]}},
        "/menu/summary": {"get": {"operationId": "summary"}},
    },
}
gateway = AgentGateway(
    name="Menu", url="https://store.example.org", base_path="/agents-api",
    server_info={"name": "org.example.store/menu", "version": "1.0.0"},
)
tools = import_openapi_tools(
    doc, base_url="https://inventory.example.org/v1",
    filter=lambda op: op.method == "get" and op.operation_id == "lookup",
    public=lambda op: op.operation_id == "lookup",
)
for tool in tools:
    tool.register(gateway)
assert [item["name"] for item in gateway.visible("tools")] == ["lookup"]
manifest = build_registry_manifest(build_mcp_server_card(gateway, connection=True))
assert manifest["remotes"][0]["url"] == "https://store.example.org/agents-api/mcp"
```

Use `parse_document` with a string, `name` for a custom operation name and `require_approval` for an approval rule. `headers` accepts a dictionary or an operation callback. `upstream_auth` can be a fixed value or a sync or async callable. `auth_header` defaults to `authorization`. To call a local test double, supply an `httpx` async transport.

## .NET

```csharp
using AgentGate.Connect;
using System.Text.Json.Nodes;

var doc = JsonNode.Parse("""
{
  "openapi":"3.1.0",
  "paths":{
    "/menu/{id}":{"get":{"operationId":"lookup","parameters":[
      {"in":"path","name":"id","required":true,"schema":{"type":"string"}}
    ]}},
    "/menu/summary":{"get":{"operationId":"summary"}}
  }
}
""")!.AsObject();
var gateway = new AgentGateway(new(
    "Menu", "https://store.example.org", BasePath:"/agents-api",
    ServerName:"org.example.store/menu", Version:"1.0.0"
));
var tools = OpenApi.Import(doc, new(
    BaseUrl:"https://inventory.example.org/v1",
    Filter:op => op.Method=="get" && op.OperationId=="lookup",
    Public:op => op.OperationId=="lookup"
));
foreach (var tool in tools) gateway.Tool(tool);
var manifest = RegistryManifest.Build(gateway.ConnectionCard());
if (RegistryManifest.Validate(manifest) is string error)
    throw new InvalidOperationException(error);
```

Use the overload that takes a parser for raw text. `Headers` accepts an operation callback. `UpstreamAuth` receives a cancellation token and returns a `ValueTask<string>`. `Transport` accepts a trusted `HttpMessageInvoker`. Use a handler with redirects and cookies disabled.

## Go

```go
package menu

import "github.com/bdbrown4/agentgate/sdks/go/gateway"
import "github.com/bdbrown4/agentgate/sdks/go/registry"

func Build() (*gateway.Gateway, map[string]any, error) {
    type obj = map[string]any
    doc := obj{"openapi":"3.1.0","paths":obj{
        "/menu/{id}":obj{"get":obj{"operationId":"lookup","parameters":[]obj{
            {"in":"path","name":"id","required":true,"schema":obj{"type":"string"}},
        }}},
        "/menu/summary":obj{"get":obj{"operationId":"summary"}},
    }}
    g, err := gateway.New(gateway.Options{
        Name:"Menu", URL:"https://store.example.org", BasePath:"/agents-api",
        ServerName:"org.example.store/menu", Version:"1.0.0",
    })
    if err != nil { return nil, nil, err }
    tools, err := gateway.ImportOpenAPITools(doc, gateway.OpenAPIOptions{
        BaseURL:"https://inventory.example.org/v1",
        Filter:func(op gateway.OpenAPIOperation) bool {
            return op.Method=="get" && op.OperationID=="lookup"
        },
        Public:func(op gateway.OpenAPIOperation) bool {
            return op.OperationID=="lookup"
        },
    })
    if err != nil { return nil, nil, err }
    for _, tool := range tools {
        if err := g.Tool(tool); err != nil { return nil, nil, err }
    }
    manifest, err := registry.BuildManifest(g.ConnectionCard())
    return g, manifest, err
}
```

For raw text provide `ParseDocument`. `UpstreamAuth` takes a `context.Context` and returns a string and error. The host can attach its own `http.RoundTripper` through `Transport`. Go walks sorted path keys to keep results deterministic across map iterations. Consumers should select tools by name.

## Rust

```rust
use std::sync::Arc;
use agentgate_connect::{
    gateway::{AgentGateway, Options, openapi::{OpenApiOptions, import_openapi_tools}},
    registry::{build_registry_manifest, validate_registry_manifest},
};
use serde_json::{Value, json};

fn build() -> Result<(AgentGateway, Value), Box<dyn std::error::Error>> {
    let doc = json!({
        "openapi":"3.1.0","paths":{
            "/menu/{id}":{"get":{"operationId":"lookup","parameters":[
                {"in":"path","name":"id","required":true,"schema":{"type":"string"}}
            ]}},
            "/menu/summary":{"get":{"operationId":"summary"}}
        }
    });
    let mut g = AgentGateway::new(Options {
        base_path:"/agents-api".into(), server_name:"org.example.store/menu".into(),
        version:"1.0.0".into(), ..Options::site("Menu", "https://store.example.org")
    })?;
    let tools = import_openapi_tools(&doc, OpenApiOptions {
        base_url:Some("https://inventory.example.org/v1".into()),
        filter:Some(Arc::new(|op| op.method=="get" &&
            op.operation_id.as_deref()==Some("lookup"))),
        public:Some(Arc::new(|op| op.operation_id.as_deref()==Some("lookup"))),
        ..Default::default()
    })?;
    for tool in tools { tool.register(&mut g)?; }
    let manifest = build_registry_manifest(&g.connection_card())?;
    validate_registry_manifest(&manifest)?;
    Ok((g, manifest))
}
```

Use `openapi::import_text` with a parser for a raw string. Supply `upstream_auth` as a function returning a boxed async result. A custom `reqwest::Client` must disable redirects and avoid ambient credentials. Each handler observes cancellation through the call token. A Rust JSON map can enumerate paths in a different order from a JavaScript object.

## What reaches the HTTP service

1. The adapter considers GET, POST, PUT, PATCH and DELETE. The filter sees the lowercase method, original path and operation ID. The default name comes from the operation ID or the method and path. Normalized names have a 64-character limit. A collision stops the import.
2. A definition on an operation overrides its path-level default with the same name and location, following the [OpenAPI Operation Object](https://spec.openapis.org/oas/v3.1.1.html#operation-object). Imported arguments occupy one flat object. Avoid reusing a name in multiple locations and keep `body` for the payload.
3. Path segments must be unencoded scalar values. Queries accept scalars and exploded form arrays. For instance `tag=["rye","tea cake"]` becomes `tag=rye&tag=tea+cake`. Cookies are excluded. Host header values take precedence, with case-insensitive matching. A credential callback can obtain a fresh service token at call time.
4. A declared JSON request body is read from `body`. The default client returns the upstream response as a text content block. HTTP errors include status and response text. Review upstream error bodies for information that a caller should never see. If needed, wrap the service with a purpose-built handler.
5. OpenAPI 3.0 nullable values and boolean exclusive bounds become JSON Schema constraints. Examples and literal enum values remain unchanged. Local references expand to a depth of 64 and at most 100,000 visits per expansion. Cyclic references stop at an empty schema. Validate recursive data in the application if deeper constraints matter.

The filter only selects candidates. Register a public policy or explicit scopes on each imported operation. Scopes win when both callbacks match. Mount an [approval gate](https://bdbrown4.github.io/agentgate/docs/native-identity/) before registering any operation marked for approval. Choose a scoped server credential and fixed base URL, keep transport hooks trusted and turn off sensitive header parameters unless the operation genuinely requires them. An upstream account has its own privileges independent of the requesting agent.

## Verify the listing locally

Save the public connection card as `card.json`. The personalized tool card includes tool definitions and belongs to a different schema. Run either command with the CLI for the installed package.

| SDK | Offline export command |
| --- | --- |
| TypeScript | `npx @bdbrown4/agentgate registry export card.json` |
| Python | `agentgate-doctor-py registry export card.json` |
| .NET | `agentgate-doctor-dotnet registry export card.json` |
| Go | `agentgate-doctor-go registry export card.json` |
| Rust | `agentgate-doctor-rs registry export card.json` |

Export prints a fresh remote-only `server.json` to standard output. Review the name, version and endpoints before saving it. Use `registry validate server.json` for an edited file. Exit code 0 means the document passed, 1 means the profile rejected it, and 2 means the command or input file needs attention. Files must be local UTF-8 JSON up to 1 MiB. The compact registry submission is limited to 128 KiB and 32 remote hosts.

Validation checks syntax locally. It cannot verify namespace ownership, DNS resolution, reachability or publication. Follow the [registry guide](https://bdbrown4.github.io/agentgate/docs/mcp-registry/) for publication. Once the listing is live, the separate `--registry org.example.store/menu` Doctor option compares the selected endpoint with the public listing anonymously.

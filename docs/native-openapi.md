# Expose one catalog operation from an existing HTTP API

A store already serves `GET /menu/{id}`. The goal is to let an assistant call `lookup` while keeping the rest of the API private. Each example builds a public gateway in the application process, imports one operation and exports its MCP connection card as a local registry manifest. No example contacts the upstream or submits a listing.

Use [TypeScript OpenAPI import](https://bdbrown4.github.io/agentgate/docs/openapi/) for the npm version. This guide assumes you have installed the matching library and explains the separate CLI where needed.

## Choose the boundary

There are three distinct addresses.

| Address | Who uses it |
| --- | --- |
| `https://inventory.example.org/v1` | The gateway calls this host when an authorized request reaches the imported tool. |
| `https://store.example.org/agents-api/mcp` | An MCP client calls the store. |
| `https://store.example.org/agents-api/mcp/server-card` | A reader fetches public connection metadata for the store. |

Replace the example origins with origins you control before serving requests. Keep the full path table in the document, including operations you exclude. For example, a literal `/menu/summary` has precedence over `/menu/{id}`. Even when the filter excludes the summary, the importer needs to know that path exists. It rejects `id=summary` on `lookup` before resolving a service credential.

Each adapter accepts a parsed OpenAPI 3.0 or 3.1 document. Convert Swagger 2.0 before importing. Keep the source under review with your application. If you accept YAML, choose a parser with safe data loading enabled and pass the parsed mapping or the language's parser callback. The SDK never downloads an external reference. The example uses the same local version `1.0.0` in all four cards. This is the version of your published server contract.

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

Use `parse_document` with a string, `name` for a custom operation name and `require_approval` for an approval rule. `headers` accepts a dictionary or an operation callback. `upstream_auth` accepts a fixed value or a callback. Both callbacks can be synchronous or asynchronous. `auth_header` defaults to `authorization`. For a local test double, supply an `httpx.AsyncBaseTransport` as `transport`.

Call `await gateway.aclose()` during application shutdown to release the shared HTTP pool for registered tools. If you use the imported tools directly, call `await tool.aclose()` after the last call to any tool from the same import. They share that pool.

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

`OpenApiOptions.transport` accepts an `OperationTransport` when a host needs to own the entire exchange. It receives a prepared `reqwest::Request` **with credentials attached** and returns a gateway result. Keep this hook private and avoid logging request headers.

## What reaches the HTTP service

The importer reads GET, POST, PUT, PATCH and DELETE operations. The filter
receives the lowercase method, original path and optional operation ID.
A tool takes its name from the operation ID or the method and path.
Normalization limits names to 64 characters. A collision fails import.

### Map arguments to HTTP

| Input | Supported mapping | Example |
| --- | --- | --- |
| Path | Required, unencoded scalar in one segment | `id: "rye"` selects `/menu/rye`. |
| Query | Scalar or exploded `form` array of scalars | `tag: ["rye", "tea cake"]` sends two `tag` values. |
| Header | Scalar in a declared header with a valid name | A host-supplied `X-Region` overrides `x-region` from the call. |
| Body | A JSON value under `body`, required only if declared required | `body: {"count": 2}` sends an object. A JSON string stays a string. |

An operation can override a [path-level parameter](https://spec.openapis.org/oas/v3.1.1.html#operation-object)
with the same name and location. Header names compare case-insensitively.
Every parameter shares a flat argument object. Avoid duplicate names across
locations and reserve `body` for a declared payload. For identifiers that
exceed the JavaScript safe integer range, use strings throughout the API,
including the schema, so every client preserves the digits.

The importer prefers a declared `application/json` body, then a concrete
`+json` type such as `application/merge-patch+json`. It sends that media
type and preserves an explicit JSON null when the schema permits it.
Write a custom handler for object parameters, compound paths,
`allowReserved: true`, nonstandard serialization, or bodies with only
wildcard, multipart, form or non-JSON media types. Avoid GET bodies in
portable APIs. The [TypeScript importer](openapi.md#argument-mapping)
uses Fetch and omits GET payloads.

### Check the generated input schema

- A local `$ref` can point to a parameter, request body or schema. Supply
  a self-contained document. External and unresolved targets fail import.
  Expansion is limited to 64 levels and 100,000 visits per expansion.
  A recursive schema edge becomes `{}`. Validate deeper data in the
  application when those constraints matter.
- In 3.0, `nullable: true` on an explicitly typed field adds the null type.
  A boolean exclusive bound set to `true` needs its matching numeric bound.
  Schema references use the target alone. In 3.1, sibling schema constraints
  apply alongside the target. A 3.1 `$ref` to a 1–10 range with an adjacent
  minimum of 3 admits 3–10. The 3.0 version admits 1–10.
- A `readOnly: true` property drops out of the input properties and
  the request body's required fields. Setting it in a request, even to
  `null`, fails before the HTTP call, including when the object allows
  extra properties.
  Check [the shared cases](../connect/openapi-conformance.py) for nested
  bodies, boolean schemas and request media types.

### Choose the caller and service permissions

1. Register an explicit public policy or scopes on each imported operation.
   Scopes take precedence. Configure the [approval gate](native-identity.md)
   before registering an operation that requires approval.
2. Pin a reviewed base URL. The imported tool runs with your service
   credential, which may see more data than the caller. For per-account
   records, enforce the account boundary at the service or in a typed handler.
   Use a custom transport only when it enforces the intended destinations,
   time and size limits, redirect policy and credential isolation.
3. Caller authorization and cookies stay at the gateway. `in: cookie`
   parameters are ignored. Sensitive header parameters such as
   `Authorization` and `Cookie` need an explicit opt-in. The opt-in
   applies only to declared arguments. Transport headers such as `Host`,
   `Content-Length`, `Transfer-Encoding` and `Content-Type` stay under
   application control. The host header callback overrides parameters and
   the service credential wins over either source.
4. The default handler returns text content. HTTP errors can include the
   status and response text. Review success and error bodies for fields
   the caller must never receive. A narrow handler can return just the
   fields you intend to publish.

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

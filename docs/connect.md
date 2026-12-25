# AgentGate Connect

**How much for two loaves, both sliced?** Write the pricing function in the language your team uses. Connect serves it through one public gateway. An anonymous caller can get the $20 quote. Only a caller with `inventory:read` can see the separate stock tool.

This guide uses a local example with fixed data. It never touches a real store, inventory or payment provider.

## Choose where your code runs

Every supported runtime can own its public HTTP routes. The same language can also run Doctor or expose a private tool service. You can deploy just one process for a single application.

| Goal | What to run |
| --- | --- |
| Host a public endpoint inside an application | Embed the [TypeScript gateway](https://bdbrown4.github.io/agentgate/docs/quickstart/), [Python ASGI app](native-python.md), [.NET middleware](native-dotnet.md), [Go HTTP handler](native-go.md) or [Rust Axum router](native-rust.md) |
| Share an origin across separate applications | Run `connect FILE` in any runtime and keep the business handlers behind it |
| Attach an existing remote MCP server or A2A agent | Select tools or skills in a JSON file and point the gateway at the existing endpoint |
| Attach a REST API with an OpenAPI document | Select individual GET or POST operations and supply the upstream base URL |
| Inspect a deployment | Run [native Doctor](native-doctor.md) or [Doctor for Node](doctor.md) independently |

The gateway process owns discovery, MCP and WebMCP, A2A routing, caller authentication, tool policy and rate limits. An embedded gateway can use application hooks, per-user authorization and shared state. A separate gateway can translate a public name such as `bakery__quote_cart` into an upstream `quote_cart` request with a service credential. The service implementation chooses how to price the order.

Use the [one-process examples](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote) if your handlers and gateway belong together. The next exercise demonstrates the two-process option. Each of the five gateway implementations can face any of the five private examples. The four Connect SDKs start at **1.0.0**. See the [installation table](https://bdbrown4.github.io/agentgate/docs/languages/#install-a-release) for package names and versions. Only the npm package promises zero runtime dependencies.

## Run a two-loaf quote

Use a checkout of [the repository](https://github.com/bdbrown4/agentgate) containing `connect/`. Run the commands from its root in a POSIX shell. Both processes bind to loopback. Choose any gateway and any private service. The simplest pair uses the same language twice.

### 1. Build the gateway and validate local files

Start with an empty working terminal and choose **one** row. The variable `ag` names the CLI executable. Use a virtual environment for Python, .NET 10 for C#, Go 1.26+ or current stable Rust. For the TypeScript option use Node.js 22.6+ and npm. The Rust path assumes the default Cargo target directory.

```sh
mkdir -p connect/artifacts
```

| Gateway | Build or install | Select the command |
| --- | --- | --- |
| TypeScript | `npm ci && npm run build` | `ag=./sdks/typescript/bin/agentgate.js` |
| Python | `python -m pip install "./sdks/python[example]"` | `ag=agentgate-doctor-py` |
| .NET | `dotnet build sdks/dotnet/DoctorCli -c Release -o connect/artifacts/cli` | `ag=./connect/artifacts/cli/DoctorCli` |
| Go | `(cd sdks/go && go build -o ../../connect/artifacts/agentgate-doctor-go ./cmd/agentgate-doctor-go)` | `ag=./connect/artifacts/agentgate-doctor-go` |
| Rust | `cargo build --locked --manifest-path sdks/rust/Cargo.toml --bin agentgate-doctor-rs` | `ag=./sdks/rust/target/debug/agentgate-doctor-rs` |

```sh
"$ag" connect connect/examples/agentgate.json --validate
```

The name `agentgate-doctor-…` is also the native CLI for running a gateway. No second runtime is required. Validation reads the local configuration, tool policies and referenced JSON files. It needs neither credentials nor a running service. A valid file still needs a matching upstream contract.

### 2. Start one private service

In a POSIX shell, create fresh credentials for this run. Keep them out of command arguments, source control and public documents.

```sh
export AGENTGATE_BAKERY_TOKEN="$(openssl rand -hex 32)"
```

Run **one** row in the same shell. The trailing `&` keeps the shell available for the gateway. Save the service process ID with `service_pid=$!`.

| Runtime | Preparation | Start the example |
| --- | --- | --- |
| TypeScript | `npm ci && npm run build` if you chose a different gateway | `node --experimental-strip-types connect/examples/bakery.ts 8001 &` |
| Python 3.11+ | In an active virtual environment, `python -m pip install "./sdks/python[example]"` | `python sdks/python/examples/bakery.py 8001 &` |
| .NET 10 | `dotnet build sdks/dotnet/Bakery -c Release` | `dotnet sdks/dotnet/Bakery/bin/Release/net10.0/Bakery.dll 8001 &` |
| Go 1.26+ | `(cd sdks/go && go build -o ../../connect/artifacts/bakery-go ./examples/bakery)` | `connect/artifacts/bakery-go 8001 &` |
| Rust, stable | `cargo build --locked --manifest-path sdks/rust/Cargo.toml --example bakery` | `sdks/rust/target/debug/examples/bakery 8001 &` |

Each program also accepts `--source 8001` in place of `8001`. It prints the same [source declaration](../connect/examples/bakery.json) without starting the server or reading the token. Inspect the result before adding it to your configuration. Regenerate it whenever a tool or its access policy changes.

### 3. Start the gateway

```sh
service_pid=$!
export AGENTGATE_READER_KEY="$(openssl rand -hex 32)"
"$ag" connect connect/examples/agentgate.json --check
"$ag" connect connect/examples/agentgate.json &
gateway_pid=$!
```

Wait for the private listener before running `--check`. This mode resolves credentials, discovers selected MCP tools, reads A2A cards and checks contracts. It never invokes a business operation. Start serving only after this succeeds. For OpenAPI, the check validates the local import and leaves the actual API uncalled.

Open the local gateway at `http://127.0.0.1:3000/` or check it with Doctor.

```sh
"$ag" doctor http://127.0.0.1:3000 \
  --domain-root --front-door --disable a2a,ucp --expect-tools bakery__quote_cart
```

The example serves `/mcp`, `/webmcp.js`, `/llms.txt`, `/agents`, `/agents.md`, an AI Catalog and connection and tool cards. It has no A2A source or UCP business profile. The root page offers Markdown through `Accept: text/markdown`. A browser with a WebMCP provider can register the public tool.

### 4. Call the public tool

The following command invokes a local example handler. Doctor’s preceding inspection listed tools only.

```sh
curl -sS http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bakery__quote_cart","arguments":{"quantity":2,"sliced":true}}}'
```

All five examples require exactly two fields. `quantity` is an integer from 1 through 12, and `sliced` is a Boolean. A missing field, a quoted number such as `"2"` or an unknown field such as `flavor` fails the quote. The `result.structuredContent` object is identical in all five examples.

```json
{"totalCents":2000,"currency":"USD","sliced":true}
```

The gateway prefixes each tool with its namespace and two underscores. A request for `bakery__check_inventory` without a key receives the same unknown-tool response as a nonexistent name. Check the scoped listing with the same CLI. The five [Doctor CLIs](native-doctor.md) in this checkout accept `--bearer-env`. If you use an older npm release, check [TypeScript Doctor help](doctor.md) for the flag before comparing authenticated results.

```sh
"$ag" doctor http://127.0.0.1:3000 --disable a2a,ucp \
  --bearer-env AGENTGATE_READER_KEY \
  --expect-tools bakery__quote_cart,bakery__check_inventory --json
```

When finished, stop both examples and clear the temporary values.

```sh
kill "$gateway_pid" "$service_pid"
unset AGENTGATE_READER_KEY AGENTGATE_BAKERY_TOKEN
```

## Use your own handlers

The registrations in this section are for the **private listener**. For an embedded public gateway, use the [SDK comparison](language-reference.md) to find the matching gateway type and tool registration method.

Start with the input contract. The examples express the same constraints through each language's schema support.

| Language | How the bakery describes the basket |
| --- | --- |
| TypeScript | An object schema with `additionalProperties: false` and numeric bounds |
| Python | `Field(ge=1, le=12)` and `@service.tool(..., reject_unknown_arguments=True)` |
| .NET | `[Range(1, 12)]` and `rejectUnknownArguments: true` on `Tool` |
| Go | Derive the schema with `jsonschema.For[Basket]`, add bounds and pass it to `AddToolWithInputSchema` |
| Rust | `#[serde(deny_unknown_fields)]` and `#[schemars(range(min = 1, max = 12))]` |

Keep the handler's business rules in sync with the schema. Python and .NET opt into rejecting extra fields for this example. Other handlers retain their existing defaults.

| SDK | Registration | Private server | Source export |
| --- | --- | --- | --- |
| [Python](../sdks/python/README.md) | `@service.tool(public=True)` or `scopes=["orders:read"]` | `service.asgi()` with ASGI lifespan | `service.source(port)` |
| [.NET](../sdks/dotnet/README.md) | `ConnectServer.Tool` with `Access.Public()` or `Access.Scoped(...)` | `AddTo` and `Map` on a dedicated ASP.NET Core app | `Source(port)` |
| [Go](../sdks/go/README.md) | `connect.AddTool` with an explicit `connect.Policy` | `Handler()` mounted at `/mcp` | `Source(port)` |
| [Rust](../sdks/rust/README.md) | `Connect::add` with `Policy::public()` or `Policy::scoped(...)` | `into_router()` on Axum | `source(port)` |

Register all handlers before exporting the source or creating the server. Exporting seals registration. Review the source as an access policy. The gateway enforces that **reviewed file** until you replace it and restart. Changing a decorator alone cannot revoke an old deployment’s public access.

The service bearer token grants access to every tool on that private listener. Bind the listener to loopback, use a private route, and grant a dedicated token only to the gateway. The service rejects browser Origin headers. Applications that need end-user identity for row-level authorization should use a separate authenticated application integration. The connector sends its service credentials upstream and does not forward a caller’s browser cookies or bearer token.

## Configuration reference

The command reads a UTF-8 JSON object. Keep referenced files in the same directory and use plain filenames ending in `.json`. Each file is limited to 1 MiB. Duplicate keys, unknown configuration fields and nested source paths are errors.

```json
{
  "version": 1,
  "site": {"name": "Connect Bakery", "url": "http://127.0.0.1:3000"},
  "clients": [
    {"name": "inventory-reader", "keyEnv": "AGENTGATE_READER_KEY", "scopes": ["inventory:read"]}
  ],
  "rateLimit": {"max": 120, "windowMs": 60000},
  "mcp": ["bakery.json"]
}
```

The [sample config](../connect/examples/agentgate.json) uses the default rate limit. Its sibling `bakery.json` contains the private endpoint, a credential variable name and the selected tools.

```json
{
  "namespace": "bakery",
  "url": "http://127.0.0.1:8001/mcp",
  "allowLoopback": true,
  "tokenEnv": "AGENTGATE_BAKERY_TOKEN",
  "tools": {
    "quote_cart": {"public": true, "annotations": {"readOnlyHint": true}},
    "check_inventory": {"scopes": ["inventory:read"], "annotations": {"readOnlyHint": true}}
  }
}
```

- `site.name` and `site.url` are required. Use the public HTTPS origin in production. An optional `site.description` appears in discovery. Top-level `instructions` supplies MCP server instructions.
- `clients` maps unique names and credential variables to explicit scopes. Each restricted tool needs at least one configured client that grants every required scope.
- Every source needs a unique `namespace`, a fixed `url` and a selection. Set `timeoutMs` from 1 through 60000, default 10000. Supply `tokenEnv` for an upstream bearer credential. Each client or service uses a different secret. Use `AGENTGATE_` names and at least 32 random bearer characters.
- Use public HTTPS destinations, or explicitly set `allowLoopback: true` for HTTP on `127.0.0.1` or `[::1]`. A peer cannot redirect the gateway to a different destination. Never let request data select configuration or a service URL.
- Choose `public: true` or a nonempty `scopes` array for each selected MCP tool and OpenAPI operation. A2A applies one policy to its selected skills. Optional MCP and OpenAPI `annotations` accept the four boolean hints. A read-only hint conveys intent and grants no permission.
- `mcp` accepts source objects or sibling file names. An optional `protocolVersion` pins `2025-11-25` or `2026-07-28` for the upstream. Selection follows the [federation rules](federation.md).
- `--host` defaults to `127.0.0.1`. A supplied `--port` wins. Otherwise the CLI takes a non-default port from `site.url` or listens on 3000. The standard ports `:443` on HTTPS and `:80` on HTTP count as omitted. For example, `https://shop.example:443` uses 3000 and `https://shop.example:8443` uses 8443. Keep the site origin aligned with the public Host and Origin seen by AgentGate. The CLI serves HTTP. Terminate public TLS at a trusted reverse proxy.
- The standalone configuration uses process-local counters. For shared state, OAuth, custom approvals or other application hooks, use an embedded [gateway](language-reference.md). The [TypeScript configuration reference](config-reference.md) and [native identity guide](native-identity.md) cover the relevant integration points.

### Existing A2A and HTTP services

The following is an example configuration for services you operate. Replace the placeholder domains, provide your own API document, and review the public choices before serving.

```json
{
  "version": 1,
  "site": {"name": "Library", "url": "https://library.example"},
  "a2a": [{
    "namespace": "desk",
    "url": "https://agent.example/a2a",
    "cardUrl": "/.well-known/agent-card.json",
    "version": "0.3",
    "skills": ["hours"],
    "public": true
  }],
  "openapi": [{
    "namespace": "library",
    "url": "https://api.example/v1",
    "document": "library.json",
    "operations": {"getHours": {"public": true, "annotations": {"readOnlyHint": true}}}
  }]
}
```

For A2A, use version `0.3` or `1.0` and a same-origin card path. A client can select the namespaced skill `desk__hours` with the `agentgate.skill` message metadata field. Enforce authorization at the upstream too, especially when a single agent supports more than one workflow.

For [OpenAPI](openapi.md), Connect selects named operations from 3.0 or 3.1 JSON documents. Include the complete route table so the importer can check the resolved URL against every documented operation of the same method. Use `operations` to select the ones you want to expose. Configure the base URL and declare inline path and query parameters with unique names.

Use simple URL-safe path segments, scalar queries or exploded form arrays of scalars, JSON object bodies for POST and JSON object responses up to 1 MiB. Header parameters, file uploads, request cookies, arbitrary verbs and redirects are outside this preview. A POST can change real data. Start with an explicitly read-only operation.

## Run as a container

Build from the repository root. The final image contains the compiled TypeScript CLI, Node, the package manifest and license. The image runs as the unprivileged `node` user. Mount configurations read-only and supply secret values at runtime.

```sh
docker build -f connect/Dockerfile -t agentgate-connect:local .
docker run --rm --network none --read-only \
  --mount "type=bind,src=$PWD/connect/examples,dst=/config,readonly" \
  agentgate-connect:local connect /config/agentgate.json --validate
```

The example service runs on the host’s loopback interface. On Linux, start the private service as above and share the host network for this local test. Keep the gateway on loopback.

```sh
docker run --rm --network host --read-only --cap-drop ALL \
  --mount "type=bind,src=$PWD/connect/examples,dst=/config,readonly" \
  -e AGENTGATE_BAKERY_TOKEN -e AGENTGATE_READER_KEY \
  agentgate-connect:local connect /config/agentgate.json --host 127.0.0.1
```

With ordinary isolated containers, loopback belongs to that container. Use a shared network namespace for a sidecar. With configured HTTPS sources, the image’s default command listens on port 3000 in the container. Restrict the published port to your reverse proxy. Run the shared CLI inside the same image with `docker run --rm agentgate-connect:local doctor https://shop.example --front-door`.

## Verify changes

The [cross-language test](../connect/conformance.mjs) starts each example with fresh credentials and compares its output with [the contract](../connect/contract.json). It checks the $20 quote, the quantity limits, malformed baskets, both MCP handshakes, hidden inventory, authenticated inventory and a browser tool registered through a test provider. No live merchant is contacted. See the [release review checklist](../connect/RELEASING.md) for package names, archive verification and the separate approval steps.

[CI](../.github/workflows/connect.yml) installs each candidate, exercises the native Doctors against every service and runs the container check. Use `node connect/conformance.mjs --gateway=all --installed --doctors` after building the installed consumers as in CI. This checks all 25 private service and gateway pairings. The harness uses Node to orchestrate the tests. Each native gateway runs its own transport, validation and routing. Use `node connect/conformance.mjs typescript` for a Node-only run. The independent [Doctor tests](../connect/doctor-conformance.py) use controlled HTTP and stdio peers with Node removed from the search path.

# CLI and portable projects

A portable project is a UTF-8 `agentgate.config.json` file. The same file can start a sample HTTP gateway in TypeScript, Python, .NET, Go or Rust. Each CLI reads the file, runs the protocol handlers and inspects the endpoint in its own runtime. The project contains data only. It cannot import executable code or choose an upstream.

Use it to test a deployment path, inspect the discovery responses or compare runtimes before writing a handler. For your own code, start with [an embedded application](https://bdbrown4.github.io/agentgate/docs/languages/). For a selection of existing MCP, A2A and OpenAPI operations, use the separate [Connect configuration](connect.md#configuration-reference).

## Choose one command

The examples below use `agentgate-doctor-py`. Replace that first word with the command for the runtime you have installed. Every row accepts `doctor URL`, `init --portable` and the other commands below. The native executable names reflect their original use as inspection tools.

| Runtime | Executable | Run directly from a source checkout |
| --- | --- | --- |
| TypeScript | `agentgate` | At the repository root run `npm ci` and `npm run build`, then use `node sdks/typescript/bin/agentgate.js`. |
| Python | `agentgate-doctor-py` | In a virtual environment run `python -m pip install ./sdks/python`, then use `python -m agentgate_connect`. |
| .NET | `agentgate-doctor-dotnet` | From the repository root use `dotnet run --project sdks/dotnet/DoctorCli --`. |
| Go | `agentgate-doctor-go` | In `sdks/go` use `go run ./cmd/agentgate-doctor-go`. |
| Rust | `agentgate-doctor-rs` | In `sdks/rust` use `cargo run --locked --bin agentgate-doctor-rs --`. |

Keep Doctor and the gateway on the same SDK release when validating a project. The TypeScript CLI selects the portable format **only** when you supply `--portable` on `init`, `check`, `simulate` or `serve`. Its normal TypeScript configuration path still executes a trusted module. The native CLIs default to the portable file and accept the flag for shared scripts. They never import a sibling `agentgate.config.ts`.

## Create a project

```sh
agentgate-doctor-py init --portable kitchen
```

This creates `kitchen/agentgate.config.json`. Existing files are preserved. To answer setup questions instead, start in a different directory with `init --portable --guided kitchen-guided`. The guided prompts ask for the site name, URL, description, key requirement, sample tool and optional A2A skill. Pressing Enter at the key prompt chooses the protected option.

The noninteractive starter contains placeholders, which make `check` exit with code `1` until you replace them. For a disposable, anonymous loopback example replace the JSON with the following file.

```json
{
  "version": 1,
  "site": {
    "name": "Example Kitchen",
    "url": "http://127.0.0.1:3000",
    "description": "Search a two-item test catalog."
  },
  "auth": "public",
  "starterTool": "catalog",
  "catalog": [
    { "id": "kettle-01", "name": "Stainless kettle", "price": 34 },
    { "id": "pan-12", "name": "12-inch skillet", "price": 49 }
  ],
  "a2aSkill": false
}
```

Use a new directory when trying another project. If you switch runtimes or working directories, point the next command at the **same absolute directory**. Pass the directory containing the file.

## Check and exercise it locally

```sh
agentgate-doctor-py check --portable kitchen
agentgate-doctor-py simulate --portable kitchen
```

`check` prints the site, interfaces, tool and access choices. A missing key in a protected project, placeholder values or an empty tool list prevents a clean check. It neither starts the persistent server nor confirms anything about a deployed site.

`simulate` starts a temporary loopback gateway. It negotiates MCP, lists tools and **calls the sample tool**. It also reads the A2A card, checks the modern MCP handshake and sends a test A2A message. The default search argument is `example`, so a response of `No products match.` is expected with this catalog. A successful request and response test the integration even when the result is empty. A key-protected starter refuses anonymous simulation.

With the TypeScript CLI, omitting `--portable` runs the handlers in `agentgate.config.ts`. A simulation calls the tools returned by the anonymous MCP listing, including any public write tools, and sends an A2A message. Use isolated test data and service credentials. For discovery and negotiation without business tool calls, use [Doctor](doctor.md) without a search fixture.

## Serve it and inspect it

```sh
agentgate-doctor-py serve --portable kitchen --host 127.0.0.1 --port 3000
```

Use another terminal for the website check.

```sh
agentgate-doctor-py doctor http://127.0.0.1:3000 --disable ucp --expect-tools search_products --json
```

Look for the MCP handshake and `toolCalls` equal to `0`. This site has no merchant profile. Unlike simulation, website inspection stops at the public documents and protocol metadata. To run an explicit request against this disposable gateway, search for the kettle.

```sh
curl -sS http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_products","arguments":{"query":"kettle"}}}'
```

The text response contains `kettle-01: Stainless kettle - $34`. Stop the server with Ctrl+C. If you select another port, change the advertised site origin too. `serve` listens over HTTP. Put TLS at a trusted edge and configure the externally visible URL before deploying any service. This example exposes synthetic data only.

## Field reference

| Field | Values and effect |
| --- | --- |
| `version` | Integer `1`. Unknown fields and duplicate JSON keys are errors. |
| `site.name` | Nonempty display name. Replace the generated value `My Company`. |
| `site.url` | Public HTTPS origin or supported local origin. Use `http://127.0.0.1:3000` for this example. Use an origin with no path, credentials, query or fragment. |
| `site.description` | Optional plain text up to 1,024 UTF-16 code units. |
| `auth` | `public` ignores `AGENT_API_KEY`. `if-set` requires a key when configured. `required` refuses startup without a key and gives the configured caller `starter:read`. |
| `starterTool` | `catalog` exposes `search_products(query)`. `echo` exposes `echo(text)`. `none` allows an empty registry for initial editing. |
| `catalog` | Up to 64 entries with unique string IDs, names and nonnegative whole-dollar prices up to 1,000,000,000. Use `[]` for other tools. This sample price format is separate from payment amounts in minor units. |
| `a2aSkill` | Boolean. When true the card includes a sample skill. The sample message handler still acknowledges messages when the flag is false. |

Use `required` when testing an authenticated configuration. Store the actual key in `AGENT_API_KEY` through your local secret manager. Run `check` and `serve` again in that environment. Add `--bearer-env AGENT_API_KEY` in the inspecting shell. A credential in a JSON file, a URL or an argument can escape into logs. Avoid `if-set` when missing configuration must stop startup.

## Other commands

| Command after the executable | Input and effect |
| --- | --- |
| `connect FILE --validate` | Validate a local [service configuration](connect.md) and the files it references. |
| `connect FILE --check` | Resolve credentials, read selected upstream contracts and check compatibility. Only `connect FILE` without those inspection flags serves them. |
| `doctor --search-quality menu.json --json` | [Check search results](search-quality.md) offline and keep queries and IDs out of CI output. |
| `doctor --stdio -- ./server` | Launch a trusted local MCP executable and list its tools. Review [functional cases](native-doctor.md#verify-a-result-on-purpose) before allowing a call. |
| `baseline capture URL --profile public --out candidate.json` | Collect a private record. Review and approve it separately before [comparing](native-doctor.md#capture-and-compare-a-contract). |
| `governance summary current.json` or `governance diff old.json current.json` | Read [host policy reports](release-review.md#compare-private-access-and-approvals) offline. |
| `registry export card.json` or `registry validate server.json` | Generate or check an [MCP Registry listing](mcp-registry.md) locally. No submission occurs. |
| `efficiency response.json --max-bytes 4096 --json` | Measure a [saved result](efficiency.md) without re-running a tool. An over-budget response exits with code 1. |
| `operations-migrate --store sqlite --file operations.db --to op` | Plan a [journal migration](operations.md). Only add `--apply` after review, backup and a coordinated stop to writes. |

These commands share an interface. They do not share a background service, cache or login. The [starter checks](../connect/starter-conformance.py) run each installed CLI in a temporary directory, including parallel creation, fresh startup, authentication and real local responses.

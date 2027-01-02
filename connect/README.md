# Cross-language tests

This directory holds the fixtures and runners for all five [SDKs](../sdks/README.md).
If you want to connect an application, start with the [integration guide](../docs/connect.md).

## Which test should I read?

| Question | Starting point |
| --- | --- |
| What does a public gateway expose to each caller? | [Gateway fixture](gateway-reference.mjs) and [expected responses](gateway-contract.json) |
| Can each Doctor inspect every gateway? | [Doctor × gateway matrix](gateway-matrix.py) and [Doctor report comparisons](doctor-matrix.py) |
| Can a public gateway use a private service in another language? | [Two-process contract](contract.json), [bakery example](examples/) and [service matrix](conformance.mjs) |
| Do external clients and browser tools work? | [Client interoperability](client-interop.py) and [browser checks](browser-conformance.py) |
| Will a hidden tool stay hidden with malformed input? | [Caller visibility and wire errors](gateway-conformance.py) and [handler lifecycle](tool-conformance.py) |
| Do workers charge the same quota window? | [Single requests and concurrent batches](rate-conformance.py) and [how to recognize local fallback](../docs/multi-instance.md#retention-and-availability) |
| Does a search find the right records? | [Ranked results and local searches](doctor-search.py) and [example plans](../examples/search-quality/) |
| Can I count tool calls separately from HTTP requests? | [MCP outcomes](mcp-analytics-conformance.py) and [cancellation cases](cancel-conformance.py) |
| Does a quote leave inventory and payment state untouched? | [Read-only contracts](contract-conformance.py) and [browser fixture](contract-host.mjs) |
| Can two routes or workers start the same purchase twice? | [Shared claims and recovery](transaction-conformance.py), [protocol adapters](transaction-protocols.py) and [browser handoff](transaction-browser.mjs) |
| Do the documented API names exist? | [TypeScript export map](check-sdk-reference.mjs) and [native name checks](guide_reference.py) |
| Do the examples compile against installed packages? | [Application clients](clients/) and [guide checks](doc-snippets.py) |

The embedded example returns eight loaves from the restricted `stock` tool.
The separate service returns twelve from `bakery__check_inventory`.
Both quote two sliced loaves at $20 without changing stock.

The [Connect workflow](../.github/workflows/connect.yml) shows the build
order, prerequisites and commands for each check. Use local fixtures for
these tests. See [reviewing a release](RELEASING.md) for package checks.

## WebMCP across browser generations

After building the five gateway examples and installing Playwright as in the
[workflow](../.github/workflows/connect.yml), run `python connect/browser-conformance.py`.
The default run supplies three test providers to an isolated browser. It
checks the public manifest, both metadata shapes, a private tool, the guide
example and cleanup. Pass a language such as `python` to run just one gateway.

To use a native browser API, set `AGENTGATE_DOCS_CHROME_PATH` to a compatible
Chrome executable, set `AGENTGATE_WEBMCP_NATIVE` to one value below, then run
the same command. Each run uses temporary browser contexts and permits
requests only to the local gateway fixtures.

| Value | Browser builds exercised | What the test reads |
| --- | --- | --- |
| `WebMCPTesting` | 146, 149, 152 | JSON text arguments. Chrome 146 registers through `navigator.modelContext` and uses the separate testing API to invoke by name. It exposes no annotations. Later previews return tool handles. |
| `WebMCP` | 159 | Object arguments, flat output schemas and `readOnlyHint` through `document.modelContext`. |
| `WebMCPv2` | Canary 162 | `ToolSource` discovery, tool execution, both response schemas and `effectHint`. |

The [native check](webmcp-native.mjs) runs both the managed loader and a
standalone deferred script on separate documents. Each makes exactly two
quote requests, one full and one compact. The managed test also checks that
a stale tool cannot invoke a local handler or send another request and
that a draft browser preserves explicit app hints. Run the historical
builds only in an isolated test environment. The website and the SDK do
not rely on `modelContextTesting` at runtime.

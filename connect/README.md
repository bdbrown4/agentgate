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
| Can I count tool calls separately from HTTP requests? | [MCP outcomes](mcp-analytics-conformance.py) and [cancellation cases](cancel-conformance.py) |
| Does a quote leave inventory and payment state untouched? | [Read-only contracts](contract-conformance.py) and [browser fixture](contract-host.mjs) |
| Can two routes or workers start the same purchase twice? | [Shared claims and recovery](transaction-conformance.py), [protocol adapters](transaction-protocols.py) and [browser handoff](transaction-browser.mjs) |
| Do the examples compile against installed packages? | [Application clients](clients/) and [guide checks](doc-snippets.py) |

The embedded example returns eight loaves from the restricted `stock` tool.
The separate service returns twelve from `bakery__check_inventory`.
Both quote two sliced loaves at $20 without changing stock.

The [Connect workflow](../.github/workflows/connect.yml) shows the build
order, prerequisites and commands for each check. Use local fixtures for
these tests. See [reviewing a release](RELEASING.md) for package checks.

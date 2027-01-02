# AgentGate Connect for Python

Host a public [AgentGate](https://github.com/bdbrown4/agentgate) gateway inside a Python 3.11+ ASGI application. The `agentgate-connect` distribution includes an independent Python Doctor and an optional private server built on the MCP Python SDK. All three run without a Node process.

**Python SDK 1.4.1** includes the public gateway, private connector and Doctor. Each SDK has its own release cycle. Compare the five implementations in the [SDK reference](https://bdbrown4.github.io/agentgate/docs/language-reference/). Check the [compatibility guide](https://bdbrown4.github.io/agentgate/docs/compatibility/) for protocol support. Payment adapters remain experimental.

Use `agentgate_connect.testing.run_read_only_contract` to [check one read-only operation](https://bdbrown4.github.io/agentgate/docs/contract-testing/) over MCP, WebMCP and A2A. In an isolated fixture, supply an independent state observer and a browser driver. The test checks the same expected result on each route and stops if monitored state changes.

Use `agentgate_connect.transactions.TransactionJournal` to [share one approved purchase across routes](https://bdbrown4.github.io/agentgate/docs/transactions/). In a disposable fixture, `agentgate_connect.testing.run_transaction_contract` checks the receipt and independently observed effects after concurrent attempts, a lost reply or cancellation. A durable store and a provider lookup are required for recovery across workers.

Use `from agentgate_connect.doctor import assess_search_quality` in a test or `agentgate-doctor-py --search-quality menu.json --json` to [check search quality](https://bdbrown4.github.io/agentgate/docs/search-quality/). Score recorded results offline, including missing IDs, unexpected matches, duplicate hits and first-match rank. Only reviewed local stdio cases can execute a search tool.

## Use this version

Activate a virtual environment with Python 3.11 or newer. Install [AgentGate Connect from PyPI](https://pypi.org/project/agentgate-connect/1.4.1/) and check the version.

```sh
python -m pip install agentgate-connect==1.4.1
python -m agentgate_connect --version
```

Import `agentgate_connect` in Python. The package also installs the `agentgate-doctor-py` command. The version reported by `agentgate_connect.__version__` identifies the SDK even when your application overrides its MCP server version. To work from source, run `python -m pip install ./sdks/python` from the repository root in a separate environment.

## Serve a public gateway

Import `AgentGateway` from `agentgate_connect`, create one instance per worker and register an async function with `@gateway.tool(...)`. Run the instance as an ASGI app. The [Python walkthrough](https://bdbrown4.github.io/agentgate/docs/native-python/) covers input and output types, Starlette routing, Uvicorn and request cancellation. Use `python -m pip install "./sdks/python[storage]"` from the repository root for the optional PostgreSQL and Redis clients.

Try the [complete bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/python/examples/gateway.py) on loopback. The example has one public tool, `quote_cart`, and one private inventory tool, `stock`. Two sliced loaves cost $20. The quote uses fixed data and takes no payment.

From the root of an [AgentGate checkout](https://github.com/bdbrown4/agentgate) run these steps in a POSIX shell with OpenSSL. Activate a fresh virtual environment first. Use a fresh reader key for the example.

```sh
python -m pip install "./sdks/python[example]"
export PORT=8000
export AGENTGATE_PREVIEW_TOKEN="$(openssl rand -hex 32)"
python sdks/python/examples/gateway.py
```

In another terminal with the same virtual environment active, inspect the gateway and then call the local quote yourself.

```sh
python -m agentgate_connect doctor http://127.0.0.1:8000 --front-door --domain-root --expect-tools quote_cart --json
curl -sS http://127.0.0.1:8000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"quote_cart","arguments":{"quantity":2,"sliced":true}}}'
```

Look for `toolCalls` equal to `0` in Doctor and `result.structuredContent.totalCents` equal to `2000` in the curl response. To inspect the private inventory tool, run Doctor again with `--bearer-env AGENTGATE_PREVIEW_TOKEN` in a shell with the same key. The example keeps this variable name for compatibility. Stop the application with Ctrl+C and clear the temporary variables. The [five-language guide](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote) includes PowerShell setup.

## Native Doctor

Inspect a site you operate with `python -m agentgate_connect https://shop.example --front-door` or the installed command `agentgate-doctor-py`. The Python engine uses asyncio and HTTPX. It runs independently of Node and of the gateway.

```python
import asyncio
from agentgate_connect import Doctor

doctor = Doctor(domain_root=True, expect_tools=("quote_cart",))
report = asyncio.run(doctor.check("http://127.0.0.1:8000"))
print(report.to_dict()["summary"])
raise SystemExit(report.exit_code)
```

`await Doctor().check_stdio(["./server"])` launches a trusted local executable and lists tools without invoking them. See [native Doctor](https://bdbrown4.github.io/agentgate/docs/native-doctor/) for explicit functional cases, limitations and the report format.

The executable `agentgate-doctor-py` also supports `init`, `check`, `simulate` and `serve` for [portable JSON projects](https://bdbrown4.github.io/agentgate/docs/native-cli/), `connect` for separate services and `baseline` for comparing the contract a caller can see. Use `--help` for the full list. The [release review guide](https://bdbrown4.github.io/agentgate/docs/release-review/) explains why policy reports and baselines stay private.

## Optional private MCP service

Use `Connect` only when a separate gateway will call this application's private tools.

```python
from agentgate_connect import Connect

service = Connect("bakery", token_env="AGENTGATE_BAKERY_TOKEN")

@service.tool(public=True, read_only=True)
def price(quantity: int) -> dict[str, int]:
    """Quote a price in USD cents."""
    if not 1 <= quantity <= 12:
        raise ValueError("Expected 1 to 12 loaves")
    return {"totalCents": quantity * 1000}

source = service.source(8001)
app = service.asgi()
```

From `sdks/python`, install with `python -m pip install ".[example,test]"`. Use `python examples/bakery.py --source 8001` to generate a source file for review. Set a fresh random service token in the environment and run `python examples/bakery.py 8001`. Use `python -m pytest` for the unit tests.

Each function requires either `public=True` or nonempty `scopes=["inventory:read"]`. The first export or ASGI build closes registration. Return a typed object. The gateway checks caller access against the **reviewed** source. Replace it and restart the gateway whenever policy changes. The service credential has access to all handlers. Bind to loopback, keep this credential separate from caller keys and run the ASGI lifespan when integrating with a framework.

Pass `reject_unknown_arguments=True` to `@service.tool` for a fixed set of named inputs. It advertises `additionalProperties: false` and rejects unexpected top-level arguments before calling your function. The default keeps the MCP SDK's normal argument handling.

See [Connect configuration](https://bdbrown4.github.io/agentgate/docs/connect/) for the gateway and client keys. For the [full private bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/python/examples/bakery.py) the gateway namespace changes `quote_cart` to `bakery__quote_cart`. Keep separate credentials for callers and backend services.

## Next steps

- [Tools and parsers](https://bdbrown4.github.io/agentgate/docs/native-tools/) and [identity and approvals](https://bdbrown4.github.io/agentgate/docs/native-identity/)
- [Discovery, WebMCP and Markdown](https://bdbrown4.github.io/agentgate/docs/native-discovery/)
- [Federation](https://bdbrown4.github.io/agentgate/docs/native-federation/) and [OpenAPI import](https://bdbrown4.github.io/agentgate/docs/native-openapi/)
- [UCP shopping](https://bdbrown4.github.io/agentgate/docs/native-ucp/) and [experimental payments](https://bdbrown4.github.io/agentgate/docs/native-payments/)

[MIT license](https://github.com/bdbrown4/agentgate/blob/main/LICENSE)

## MCP connection analytics

Use [`McpAnalytics`](https://bdbrown4.github.io/agentgate/docs/mcp-analytics/) to
count discovery, initialization, tool lists and tool calls. Send increments
to your application's logger or inspect hourly totals in memory. The
gateway separates successful calls, errors, pending approvals and
cancellations. This feature is off by default. The SDK sends no telemetry
to an external service.

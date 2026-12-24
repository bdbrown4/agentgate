# AgentGate Connect for Python

Use a typed Python function as a tool in an [AgentGate](https://github.com/bdbrown4/agentgate) deployment. This preview uses the official MCP Python SDK and serves a private ASGI endpoint. Python 3.11 or newer is required.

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

From this directory, install with `python -m pip install ".[example,test]"`. Use `python examples/bakery.py --source 8001` to generate a source file for review. Set a fresh random service token in the environment and run `python examples/bakery.py 8001`. Use `python -m pytest` for the unit tests.

Each function requires either `public=True` or nonempty `scopes=["inventory:read"]`. The first export or ASGI build closes registration. Return a typed object. The gateway checks caller access against the **reviewed** source. Replace it and restart the gateway whenever policy changes. The service credential has access to all handlers. Bind to loopback, keep this credential separate from caller keys and run the ASGI lifespan when integrating with a framework.

Pass `reject_unknown_arguments=True` to `@service.tool` for a fixed set of named inputs. It advertises `additionalProperties: false` and rejects unexpected top-level arguments before calling your function. The default keeps the MCP SDK's normal argument handling.

## Native Doctor

Inspect a site you operate with `python -m agentgate_connect https://shop.example --front-door` or the installed command `agentgate-doctor-py`. The Python engine uses asyncio and HTTPX. It runs independently of Node and of the gateway.

```python
import asyncio
from agentgate_connect import Doctor

doctor = Doctor(domain_root=True, expect_tools=("bakery__quote_cart",))
report = asyncio.run(doctor.check("http://127.0.0.1:3000"))
print(report.to_dict()["summary"])
raise SystemExit(report.exit_code)
```

`await Doctor().check_stdio(["./server"])` launches a trusted local executable and lists tools without invoking them. See [native Doctor](https://bdbrown4.github.io/agentgate/docs/native-doctor/) for explicit functional cases, limitations and the report format.

[Gateway setup, scopes and verification](https://bdbrown4.github.io/agentgate/docs/connect/) · [Complete example](https://github.com/bdbrown4/agentgate/blob/main/sdks/python/examples/bakery.py) · MIT

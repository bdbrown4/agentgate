import asyncio

import pytest
from agentgate_connect.testing import ContractFailure, run_read_only_contract


def test_state_is_detached_and_adapter_failure_is_private():
    calls = []
    state = {"orders": []}

    async def exchange(req):
        calls.append(req["path"])
        state["orders"].append("order id")
        raise RuntimeError("payment credentials")

    with pytest.raises(ContractFailure) as e:
        asyncio.run(run_read_only_contract(
            tool="quote_cart", input={}, expected={"total": 2000}, observe=lambda: state,
            exchange=exchange, web_mcp=lambda *_: {"data": {}}))
    assert str(e.value) == "Read-only contract failed: mcp/state"
    assert e.value.__context__ is None
    assert calls == ["/mcp"]


def test_missing_browser_and_lossy_values_fail_before_dispatch():
    def never(*args):
        pytest.fail("no callbacks should run")

    for args, browser in [({}, None), ({"qty": float("nan")}, never), ({42: True}, never)]:
        with pytest.raises(ContractFailure, match="setup/setup"):
            asyncio.run(run_read_only_contract(
                tool="quote_cart", input=args, expected={"total": 2000}, observe=never,
                exchange=never, web_mcp=browser))

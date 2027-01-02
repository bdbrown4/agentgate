"""Keep discovery deadlines distinct from caller cancellation."""

import asyncio

import pytest

from agentgate_connect._federation_http import Source
from agentgate_connect._federation_mcp import discover


def upstream(started, events):
    async def wait_for_cancel(_request):
        started.set()
        await asyncio.Event().wait()

    return Source(
        "mcp",
        {
            "namespace": "bakery",
            "protocolVersion": "2026-07-28",
            "url": "https://fixture.example/mcp",
            "timeoutMs": 3000,
            "fetch": wait_for_cancel,
        },
        None,
        None,
        events.append,
    )


def test_early_timer_tick_is_still_a_discovery_timeout(monkeypatch):
    async def run():
        started, events = asyncio.Event(), []
        loop = asyncio.get_running_loop()
        schedule = loop.call_at

        def early_tick(when, callback, *args, **kwargs):
            # Model the outer timeout firing before its nominal clock tick.
            # The inner HTTP exchange retains its full time budget.
            monkeypatch.setattr(loop, "call_at", schedule)
            return schedule(loop.time(), callback, *args, **kwargs)

        monkeypatch.setattr(loop, "call_at", early_tick)
        with pytest.raises(RuntimeError, match="Federation discovery failed"):
            await discover(upstream(started, events))
        await asyncio.sleep(0)
        assert started.is_set()
        assert [event["outcome"] for event in events] == ["timeout"]

    asyncio.run(run())


def test_external_cancellation_is_not_a_timeout():
    async def run():
        started, events = asyncio.Event(), []
        task = asyncio.create_task(discover(upstream(started, events)))
        await asyncio.wait_for(started.wait(), 1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.sleep(0)
        assert [event["outcome"] for event in events] == ["cancelled"]

    asyncio.run(run())

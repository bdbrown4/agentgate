import asyncio

from agentgate_connect import AgentGateway, ApprovalGate, McpAnalytics
from fixture_approval import exchange, SITE


async def run(store, c):
    entered = asyncio.Event()
    release = asyncio.Event()
    trace = []

    async def step(phase):
        trace.append(phase)
        if c["phase"] != phase:
            return
        if trace.count(phase) == len(c["calls"]):
            entered.set()
        try:
            await release.wait()
        except asyncio.CancelledError:
            # A host callback may finish late even if its caller gave up.
            await release.wait()

    async def parse(args):
        await step("parse")
        return args

    gate = ApprovalGate(store, path="/review", csrf_secret="fixture-only", require=["fold"],
                        channels=[("fixture", lambda _: step("approval"))]) if c["phase"] == "approval" else None
    metrics = McpAnalytics()
    g = AgentGateway(name="Deadline", mcp_analytics=metrics, url=SITE, approvals=gate, state=store,
                     keys=[{"key": "alice"}, {"key": "bob"}],
                     before_tool_call=lambda _: step("before"), after_tool_call=lambda *_: step("after"))

    @g.tool("fold", public=True, timeout_ms=c["timeout"], parse_input=parse)
    async def fold(*_):
        await step("run")
        return {"content": [{"type": "text", "text": "done"}]}

    calls = [asyncio.create_task(exchange(g, item)) for item in c["calls"]]
    try:
        await asyncio.wait_for(entered.wait(), 5)
        ack = (await exchange(g, c["cancel"]))["status"] if c.get("cancel") else 0
        if c.get("delay"):
            await asyncio.sleep(c["delay"] / 1000)
        if c["wait"]:
            await asyncio.wait_for(asyncio.shield(calls[0]), 5)
        release.set()
        replies = await asyncio.wait_for(asyncio.gather(*calls), 5)
        await asyncio.sleep(0)
        return dict(ack=ack, replies=replies, trace=trace, counts=metrics.snapshot())
    finally:
        release.set()

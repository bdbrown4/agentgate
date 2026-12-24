import asyncio
from agentgate_connect import AgentGateway, RateLimiter
from fixture_approval import SITE, reviewer, exchange


async def run(store, c):
    checked = 0

    async def verify(key, _):
        nonlocal checked
        checked += 1
        if c.get("parallel"):
            await asyncio.sleep(.15)
        if key in ("alice", "bob", "renewed"):
            return reviewer("alice" if key == "renewed" else key)

    rate = RateLimiter(c["max"], c["windowMs"], None if c.get("local") else store, c.get("trust", False))
    g = AgentGateway(name="Quota test", url=SITE, keys=[{"key": "static"}], verify=verify,
                     required=c.get("required", False), rate_limit=rate)
    if c.get("parallel"):
        replies = await asyncio.gather(*(exchange(g, req) for req in c["requests"]))
    else:
        replies = [await exchange(g, req) for req in c["requests"]]
    return dict(checked=checked, replies=replies)

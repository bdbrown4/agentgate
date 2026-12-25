from agentgate_connect import AgentGateway, MemoryTaskStore, StateTaskStore, a2a_reply_modes, a2a_reply_parts
from fixture_approval import SITE, exchange


async def run(store, c):
    if c.get("action") == "reply":
        return dict(modes=a2a_reply_modes(c.get("modes")), parts=a2a_reply_parts(c["value"], c.get("modes")))
    if c.get("action") == "evict":
        mem = MemoryTaskStore(limit=2)
        for key in "abac":
            await mem.set(dict(id=key))
        return [await mem.get(k) is not None for k in "abc"]
    tasks = StateTaskStore(store, c["ttlMs"]/1000 if c.get("ttlMs") else None)
    g = AgentGateway(name="A2A test", url=SITE, state=store, required=not c.get("allowAnonymous", False),
                     keys=[{"key": "alice", "scopes": ["talk"]}, {"key": "bob"}],
                     a2a=dict(store=tasks, scopes=c.get("scopes", []), on_message=lambda msg, ctx: c["event"]))
    return await exchange(g, c)

from agentgate_connect import (
    AgentGateway, GatewayPlugin, ApprovalGate, RateLimiter,
    GovernanceCounter, build_governance_report, summarize_governance_report, compare_governance_reports
)
from fixture_approval import SITE


def unavailable(*_):
    raise AssertionError("Host callback ran during governance capture")


def run(store, c):
    if c["action"] == "read":
        try:
            if "next" in c:
                return compare_governance_reports(c["report"], c["next"])
            return summarize_governance_report(c["report"])
        except ValueError:
            return None
    if c["mode"] == "empty":
        return build_governance_report(AgentGateway(name="Policy",url=SITE), **c["labels"])
    count = GovernanceCounter()
    for kind in ("request", "tool_call", "approval", "a2a_message", "tool_call", "unrelated"):
        count.on_event({"type":kind, "agent":"do-not-log-this"})
    rule = {"dynamic":unavailable, "all":["*"]}.get(c["mode"], ["reserve"])
    g = AgentGateway(name="Policy", url=SITE, state=store, require_explicit_policy=c["mode"]!="legacy",
        rate_limit=RateLimiter(20,30000,store,True), origins=["*", "https://reader.example", "https://buyer.example"],
        allow_private_network=True, allowed_hosts=["mirror.example","proxy.example:8443"],
        required=True, keys=[dict(key="do-not-log-this")], a2a={"scopes":["tasks"]}, on_event=count.on_event,
        approvals=ApprovalGate(store, require=rule, ttl_ms=45000, separate_requester=True),
        before_tool_call=unavailable, after_tool_call=unavailable)

    def setup(api):
        api.tool("reserve", scopes=["shop:write","do-not-log-this secret"], title="do-not-log-this 🍞")(unavailable)
        api.tool("quote", public=True, annotations=dict(readOnlyHint=True,title="Price"))(unavailable)
        api.tool("mail", public=True, requires_approval=True)(unavailable)
        if c["mode"]=="legacy":
            api.tool("old")(unavailable)
        api.resource("doc://do-not-log-this", name="Manual", scopes=["docs"])(unavailable)
        api.prompt("browse")(unavailable)
        api.skill(dict(id="suggest",name="Suggest",description="Suggest an item."))
    g.use(GatewayPlugin("shop",setup))
    return build_governance_report(g, **c["labels"], activity=count.snapshot())

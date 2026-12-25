from copy import deepcopy
from agentgate_connect import AgentGateway, InputIssue, validate_json_schema
from fixture_approval import SITE, exchange


async def run(c):
    trace = []
    action = c["action"]

    def record(stage, value):
        trace.append([stage, deepcopy(value)])

    async def parse(args):
        record("parse", args)
        if action == "reject":
            raise InputIssue("qty: invalid")
        if action == "fault":
            raise RuntimeError("private diagnostic")
        if action == "retire":
            g.unregister("tools", "fold")
        return {"count": int(args["qty"])}

    def validate(schema, value):
        record("validate", schema)
        return "declined" if c.get("custom") == "reject" else validate_json_schema(schema, value)

    async def before(ctx):
        record("before", ctx["args"])
        if action == "block":
            raise RuntimeError("private diagnostic")
        if action == "remove":
            g.unregister("tools", "fold")
        if action == "early":
            return c["reply"]

    async def after(ctx, result):
        record("after", ctx["args"])
        if action == "error":
            raise RuntimeError("private diagnostic")
        if action == "replace":
            return c["replacement"]

    async def fold(args, ctx):
        record("run", {"args": args, "mark": ctx.meta["mark"]})
        if action == "fail":
            raise RuntimeError("private diagnostic")
        return c["reply"]

    g = AgentGateway(name="Tools", url=SITE, before_tool_call=before, after_tool_call=after,
                     validator=validate if c.get("custom") else None, keys=[dict(key="trusted", scopes=["read"])])
    try:
        g.tool("fold", public=not c["hidden"], scopes=["read"] if c["hidden"] else [], description="Price it.",
               input_schema=c["input"], output_schema=c["schema"], parse_input=parse if c["parser"] else None)(fold)
    except ValueError:
        return dict(declared=False)
    return dict(declared=True, response=await exchange(g, c["request"]), trace=trace)

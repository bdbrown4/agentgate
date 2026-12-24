from starlette.responses import Response
from agentgate_connect import AgentGateway
from fixture_approval import SITE, exchange


async def run(c):
    g = AgentGateway(name="Routes", url=SITE, base_path="/api", origins=c["origins"], allow_private_network=c["private"],
                     required=True, keys=[{"key": "read"}])

    def render(label):
        return lambda *_: Response(label, headers={"x-renderer": label})

    g.route("GET", "/stock/*")(render("first"))
    g.document("/stock/today")(render("shadowed"))
    g.document("/notice/")(render("shared"))
    g.document("/report", authenticated=True)(render("private"))
    g.route("ANY", "/v1/*")(render("any"))
    return dict(paths=[[g.matches_path(p), g.is_document(p)] for p in c["paths"]],
                replies=[await exchange(g, r) for r in c["requests"]])

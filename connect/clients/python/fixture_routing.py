from starlette.responses import Response
from agentgate_connect import AgentGateway
from fixture_approval import SITE, exchange


async def run(c):
    mode = c.get("counter")
    count = ((lambda body: len(body.encode("utf-8")) + 7) if mode == "bytes"
             else (lambda _: mode) if type(mode) is int else mode)
    g = AgentGateway(name=c.get("siteName", "Routes"), url=SITE, base_path="/api", origins=c["origins"], allow_private_network=c["private"],
                     description=c.get("description", ""), server_info=c.get("server"),
                     a2a=dict(skills=c.get("skills", [])), protocol_versions=c.get("versions", []),
                     instructions=c.get("instructions", ""),
                     guides=dict(agents=True, agentsMarkdown=True, llmsTxt=c.get("rich"), tokens=count),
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

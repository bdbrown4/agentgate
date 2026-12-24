from agentgate_connect import AgentGateway, AgentCounter, public_document_handler
from starlette.requests import Request
from starlette.responses import Response
from fixture_approval import SITE


def request(method, target, headers):
    path, _, search = target.partition("?")
    return Request(dict(type="http", method=method, scheme="https", path=path, raw_path=path.encode(),
                        query_string=search.encode(), server=("review.example",443),
                        headers=[(k.lower().encode(),v.encode()) for k,v in headers.items()]))


async def run(c):
    try:
        if c.get("action") == "count":
            events = []
            def collect(row):
                events.append(dict(row))
                if c["broken"]:
                    raise ValueError("offline")
            counter = AgentCounter(hours=c["hours"], domain_root=c["domainRoot"], base_path=c["basePath"], on_count=collect)
            reqs = [request(m,p,{"x-api-key":"private"}) for m,p in c["requests"]]
            for i,status,original,markdown in c["calls"]:
                counter.record(reqs[i],status,original=reqs[original] if original is not None else None,markdown=markdown)
            return dict(events=events,snapshot=counter.snapshot())
        g = AgentGateway(name="Bakery",url=SITE,base_path="/api",guides=dict(agents=True,agentsMarkdown=True),
                         surfaces={k:False for k in c.get("off",[])})
        if c.get("custom"):
            g.route("GET","/llms.txt")(lambda _:Response("secret"))
        seen = None
        async def render(req):
            nonlocal seen
            seen = dict(method=req.method,url=str(req.url),headers=dict(req.headers))
            return Response("static",headers=c.get("extra",{}))
        handle = public_document_handler(g,documents=c["documents"],origins=c["origins"],
            signals=c["signals"],render=render if c.get("render") else None)
        r = await handle(request(c["method"],c["path"],c["headers"]))
        if not r:
            return dict(skip=True)
        return dict(seen=seen,headers=dict(r.headers),status=r.status_code,body=bool(r.body))
    except ValueError:
        return dict(invalid=True)

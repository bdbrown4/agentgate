"""Verify anonymous public documents and fixed-label counters in isolated consumers."""
import sys
from itertools import product
from consumer import COMMANDS, sessions

DOCS = {"llms":"/llms.txt","agents":"/agents","agents-md":"/agents.md","catalog":"/.well-known/ai-catalog.json",
        "a2a-card":"/.well-known/agent-card.json","a2a-alias":"/.well-known/agent.json",
        "mcp-connection-card":"/mcp/server-card","mcp-connection-alias":"/.well-known/mcp/server-card.json",
        "webmcp-script":"/webmcp.js"}
READER = "https://reader.example"


def examples():
    paths = [*DOCS.values(),"/.well-known/mcp-server-card.json","/mcp","/a2a","/unknown","/",
             "/.well-known/ucp","/ucp/mcp","/ucp/catalog/search","/ucp/catalog/lookup","/ucp/catalog/product"]
    for domain, base in product([False, True], ["","/api/"]):
        requests = [[m, p + "?key=private"] for m,p in product(["GET","HEAD","POST","DELETE"], paths + ["/api"+s for s in paths])]
        calls = [[i,status,None,False] for i in range(len(requests)) for status in (308,400)]
        n = len(requests)
        requests.extend([["HEAD","/.well-known/mcp/server-card.json"],["GET","/api/mcp/server-card"],
                         ["GET","/other"],["GET","/other"],["HEAD","/other"],["POST","/ucp/mcp"]])
        calls.extend([[n+1,404,n,False],[n,200,None,False],[n+2,400,None,True],[n+3,500,None,True],
                      [n+4,404,None,False],[n+4,200,None,True],[n+5,200,None,False]])
        yield dict(action="count",basePath=base,domainRoot=domain,broken=domain,hours=3,requests=requests,calls=calls)
    for hours in [0,25]:
        yield dict(action="count",basePath="",domainRoot=True,hours=hours,requests=[],calls=[])

    def doc(path="/llms.txt",method="GET",**changes):
        headers={"origin":READER, "accept":"text/markdown","a2a-version":"1.0","cookie":"private",
                 "authorization":"Bearer private","x-custom":"private","x-api-key":"private",**changes.pop("headers",{})}
        return dict({"path":"/api"+path+"?private=value","method":method, "headers":headers,
             "origins":[READER], "documents":list(DOCS),"signals":{"search":"yes","ai-train":"no"}},**changes)
    for path,method in product(paths,["GET","HEAD","POST","OPTIONS"]):
        yield doc(path,method)
    for key in ["mcp-tool-card","__proto__","mcp","/checkout","toString"]:
        yield doc(documents=[key])
    for path,off in [("/llms.txt","llmsTxt"),("/mcp/server-card","mcp"),(DOCS["a2a-card"],"a2a"),(DOCS["catalog"],"aiCatalog")]:
        yield doc(path,off=[off],custom=off=="llmsTxt",render=True)
    for path,method,origins in product(["/agents.md",DOCS["a2a-card"]],["GET","HEAD","OPTIONS"],[["*"],[READER],[]]):
        yield doc(path,method,origins=origins,render=True,
                  headers={"Access-Control-Request-Headers":"Accept, A2A-Version"},
                  extra={"vary":"Origin, accept","Content-Signal":"search=no","Access-Control-Allow-Private-Network":"true"})
    for extra in [{"Set-Cookie":"private"},{"Vary":"Authorization, Accept"},{"Vary":"cookie"},{"vary":"X-API-Key"},
                  {"www-authenticate":"test"},{"Access-Control-Allow-Credentials":"false"},
                  {"Access-Control-Allow-Origin":"http://other","access-control-expose-headers":"X-Extra"}]:
        yield doc(render=True,extra=extra)
    for fields in [{"Access-Control-Request-Headers":"Authorization"},{"Access-Control-Request-Method":"POST"},
                   {"Access-Control-Request-Method":"HEAD"},{"origin":"null"},{"origin":""}]:
        yield doc(method="OPTIONS",headers=fields)


def normalized(obj, params):
    if "events" in obj:
        for key in ["events","snapshot"]:
            for event in obj[key]:
                assert set(event)=={"hour","method","surface","outcome","count"} and event.pop("hour")%3_600_000==0
                assert "private" not in str(event) and "/" not in str(event)
        assert sum(v["count"] for v in obj["snapshot"])==len(obj["events"])
    if "headers" in obj:
        h = obj["headers"]
        assert "access-control-allow-credentials" not in h and "access-control-allow-private-network" not in h
        if obj["seen"]:
            assert "private" not in str(obj["seen"])
        if obj["status"]==403:
            assert not obj["body"] and "access-control-allow-origin" not in h
        if params["method"]!="GET":
            assert not obj["body"]
        keep = ("access-control-allow-origin","access-control-allow-methods","access-control-allow-headers",
                "content-signal","access-control-expose-headers","vary","allow")
        obj["headers"]={k:v for k,v in h.items() if k in keep}
        for k in ("vary","access-control-expose-headers"):
            if k in obj["headers"]:
                fields={v.strip().lower() for v in obj["headers"][k].split(",")}
                obj["headers"][k]=sorted(fields)
    return obj


if __name__ == "__main__":
    targets = list(dict.fromkeys(["typescript", *(sys.argv[1:] or COMMANDS)]))
    with sessions(targets) as peers:
        for p in peers:
            p("open",store="memory",namespace="traffic")
        for i,params in enumerate(examples()):
            expected=normalized(peers[0]("traffic",**params),params)
            if i < 4:
                assert len(expected["events"])>20
            for p in peers[1:]:
                got=normalized(p("traffic",**params),params)
                if got!=expected:
                    if "snapshot" in expected and "snapshot" in got:
                        for j,(actual,want) in enumerate(zip(got["events"],expected["events"])):
                            assert actual==want,(p.name,i,j,actual,want)
                        raise AssertionError((p.name,i,len(got["snapshot"]),len(expected["snapshot"])))
                    raise AssertionError((p.name,i,params.get("method"),params.get("path"),got,expected))
        print("PASS",i+1,"counter and anonymous public document cases across",*targets)

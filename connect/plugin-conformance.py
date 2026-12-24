"""Named plugins remain live after startup. Removal and re-registration must recheck access."""
import json
import sys
from datetime import datetime
from consumer import COMMANDS, sessions


def request(method, member=False):
    if method.startswith("/"):
        return dict(method="GET",path=method,headers={})
    headers={"Accept":"application/json","Content-Type":"application/json"}
    if member:
        headers["X-Api-Key"]="trusted"
    return dict(method="POST",path="/mcp",headers=headers,body=json.dumps(dict(jsonrpc="2.0",id=1,method=method,
        params={"name":"menu__list","arguments":{}} if method=="tools/call" else {})))


def examples():
    for prefix in ["menu","food",""]:
        yield dict(prefix=prefix,requests=[request(k) for k in ["tools/list","resources/list","prompts/list",
                  "/.well-known/agent-card.json","/.well-known/mcp-server-card.json","/webmcp.js","tools/call"]] +
                   [request("tools/list",True),request("tools/call",True)])


def exercise(p,c):
    key=(c["prefix"]+"__" if c["prefix"] else "")+"list"
    for req in c["requests"]:
        if "body" in req: req["body"]=req["body"].replace("menu__list",key)
    r=p("plugin",**c)
    assert r["revisions"]==[0,1,2,3] and r["removed"] and not r["missing"], (p.name,r["revisions"])
    assert r["owners"]==["catalog"]*4 and r["blocked"] and r["duplicate"], (p.name, r["owners"],r["blocked"],r["duplicate"])
    def response(k,i):
        x=r[k][i]
        assert x["status"]==200,(p.name,k,i,x)
        return json.loads(x["body"])
    def names(k,i):
        return [tool["name"] for tool in response(k,i)["result"]["tools"]]
    assert not names("before",0) and names("open",0)==[key]
    assert not names("deleted",0) and not names("scoped",0) and names("scoped",7)==[key]
    assert response("open",1)["result"]["resources"][0]["uri"]=="shop://menu"
    slug=c["prefix"]+"__" if c["prefix"] else ""
    assert response("open",2)["result"]["prompts"][0]["name"]==slug+"browse"
    assert response("open",3)["skills"][0]["id"]==slug+"suggest"
    assert key==response("open",4)["tools"][0]["name"] and not response("scoped",4)["tools"]
    for state in ("open","scoped","deleted"):
        assert (('"name":"'+key+'"') in r[state][5]["body"])==(state=="open"),(p.name,state)
    for k in ["deleted","scoped"]:
        assert response(k,6)["error"]["code"]==-32602
    assert response("open",6)["result"]["content"][0]["text"]=="old"
    assert response("scoped",8)["result"]["content"][0]["text"]=="new"
    logged = r["events"]
    assert "trusted" not in json.dumps(logged)
    assert all(datetime.fromisoformat(v["ts"]).tzinfo for v in logged)
    calls=[v for v in logged if v["type"]=="tool_call"]
    visits=[v for v in logged if v["type"]=="request"]
    assert len(visits)==len(c["requests"])*4 and all(
        v["status"]==200 and v["durationMs"]>=0 for v in visits), (p.name,visits)
    assert len(calls)==4 and sum(x["ok"] for x in calls)==3, (p.name,calls)
    assert all(x["tool"]==key and set(x)=={"ts","type","tool","agent","ok"} for x in calls)
    assert [x["agent"] for x in calls if not x["ok"]]==["anonymous"]
    return len(c["requests"])*4


if __name__=="__main__":
    with sessions(sys.argv[1:] or COMMANDS) as peers:
        for p in peers:
            p("open",store="memory",namespace="registry")
            n=sum(exercise(p,c) for c in examples())
            print("PASS",p.name,n,"plugin requests, policy changes, owners, revisions, conflicts and namespaces",flush=True)

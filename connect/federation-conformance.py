"""Only the local operator may configure upstreams. Real JSON-RPC peers on ephemeral loopback ports."""
import argparse
from base64 import b64encode
from contextlib import ExitStack
import select
import socket
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
import secrets
from threading import Thread
import time
from urllib.parse import urlsplit

from consumer import COMMANDS, sessions

LEGACY = "2025-11-25"
MODERN = "2026-07-28"
REVIEW = {"deployment":"ci", "metadata":{"mcp:bakery":{"reviewStatus":"approved","reviewedAt":"2026-09-01T00:00:00Z",
          "owner":"Team 1","reviewRef":"APP-12","dataClass":"public","credentialStatus":"active"}}}
HINTS = {"title":"Search 🍞", "readOnlyHint":True, "openWorldHint":True, "idempotentHint":True,"destructiveHint":False}
MCP = dict(namespace="bakery",url="https://supplies.example/mcp",tools={
    "menu":dict(public=True,annotations=HINTS), "stock":dict(scopes=["read"])})
A2A = dict(namespace="help",url="https://agent.example/a2a",skills=["plan"],scopes=["talk"])
PLAN = dict(review=REVIEW, mcp=[MCP], a2a=[A2A])


def plan_tests(p):
    def plan(**cfg):
        return p("federation", action="plan", **{**PLAN, **cfg})
    def diff(a,b):
        return p("federation", action="diff", approved=a, candidate=b)
    observed = []
    for args in [
        {}, dict(enabled=True), dict(enabled=False), dict(switch="error",service=True),
        dict(scopes=["tasks","https://permission.example/orders","tasks"],required=True),
        dict(origins=["https://supplies.example","https://agent.example/"]),
        dict(a2a=[dict(A2A,version="1.0",skills=["shop","https://agent.example/long id"],cardUrl="../card")]),
        dict(mcp=[dict(MCP,protocolVersion=MODERN,tools=dict(other=dict(public=True)))]),
        dict(mcp=[],a2a=[]), dict(approval=["*"]),dict(approval=["bakery__stock"]),
        dict(mcp=[dict(MCP,tools={"menu":dict(public=True,requiresApproval=True)})],approval=["reserve"]),
        dict(mcp=[dict(MCP,url="https://SUPPLIES.example:443/test/../mcp?profile=no-log")]),
        dict(review=dict(deployment="ci")), dict(mcp=[dict(MCP,tools={"stock":dict(public=True)})]),
    ]:
        report = plan(**args)
        assert report.get("status")=="planned", (p.name,args,report)
        assert report["agentgate"] and report["capturedAt"]
        assert not any(k in json.dumps(report) for k in ("https://","no-log","Search","operator")), (p.name,report)
        observed.append({k:v for k,v in report.items() if k not in ("agentgate","capturedAt")})
    # Keep the configured source and allowed origin identical. An unrelated
    # origin would exercise only the host allowlist, bypassing address checks.
    def at_origin(address):
        origin = "https://" + address
        return plan(mcp=[dict(MCP, url=origin+"/mcp")], a2a=[], origins=[origin])
    assert at_origin("8.8.8.8").get("status") == "planned"  # Plan only, never contact it.
    for address in ("192.168.1.1", "127.0.0.1", "[::1]"):
        assert at_origin(address) == dict(invalid=True, checks=0, credentials=0), (p.name, address)
    for args in [dict(mcp=[MCP,MCP]),dict(noIdentity=True),dict(surfaces={"a2a":False}),
                 dict(surfaces={"mcp":False}),dict(origins=[]),dict(origins=["https://*.example"]),
                 dict(origins=["https://supplies.example/path"]),dict(origins=["http://supplies.example"]),
                 dict(origins=["https://127.0.0.1"]),dict(origins=["https://192.168.1.1"]),
                 dict(review=dict(deployment="https://lab.example")),dict(review=dict(deployment="ci",metadata={
                   "mcp:demo":{"reviewedAt":"2026-02-29T00:00:00Z"}})),
                 *[dict(mcp=[dict(MCP,**prop)]) for prop in [
                    dict(namespace="bad__namespace"),dict(namespace="_a"),dict(namespace="a"*49),
                    dict(url="http://a.example/private"),dict(url="https://a:p@a.example/"),
                    dict(url="https://a.example/#frag"),dict(protocolVersion="3.0"),
                    dict(timeoutMs=0),dict(timeoutMs=2**31),dict(tools={}),dict(tools={"x/y":dict(public=True)}),
                    dict(tools={"m":dict(public=False)}),dict(tools={"m":dict(public=True,scopes=["x"])}),
                    dict(tools={"m":dict(public=True,requiresApproval=True)}),dict(tools={"m":dict(scopes=[])}),
                    dict(tools={"m":dict(scopes=[" "])}),dict(tools={"m":dict(public=True,annotations=dict(untested=True))})]],
                 *[dict(a2a=[dict(A2A,**prop)]) for prop in [
                    dict(version="2.0"),dict(skills=[]),dict(skills=["a","a"]),dict(skills=[" "]),
                    dict(cardUrl="https://elsewhere.example/")]]]:
        result = plan(**args)
        assert result == dict(invalid=True,checks=0,credentials=0), (p.name,args,result)
    diffs=[]
    for item in observed:
        d=diff(observed[0],item)
        assert d.get("coverage")=="plan" and not d["incomplete"], (p.name,d)
        diffs.append(d)
    assert not diffs[0]["reviewRequired"] and diffs[0]["changes"]==[]
    assert not diffs[-2]["reviewRequired"] and diffs[-2]["changes"][0]["fields"]==["metadata"]
    assert diff(observed[0],dict(observed[0],deployment="other")).get("invalid")
    assert diff(observed[0],dict(observed[0],sources=observed[0]["sources"]*2)).get("invalid")
    return observed,diffs


class Upstream(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def send(self, value, headers=None, status=200, mime="application/json"):
        data=value if isinstance(value,bytes) else json.dumps(value,ensure_ascii=False).encode()
        self.send_response(status)
        for k,v in (headers or {}).items():
            self.send_header(k,v)
        self.send_header("content-type",mime)
        # HTTP/1.0 closes implicitly. Clients must observe the protocol version.
        if status != 204:
            self.send_header("content-length",str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except ConnectionError:
            pass

    def dispatch(self):
        server = self.server
        url = urlsplit(self.path)
        mode = url.path.rsplit("/",1)[-1]
        headers={k.lower():v for k,v in self.headers.items()}
        data=self.rfile.read(int(headers.get("content-length","0")))
        request=json.loads(data) if data else {}
        method=request.get("method",self.command)
        params=request.get("params",{})
        server.events.append((self.path,method,headers,params))
        if mode=="redirect":
            return self.send({},{"location":"/never"},302)
        if mode=="slow":
            time.sleep(0.4)
        if method=="GET":
            skill=dict(id="plan",name="Plan\npickup",description="Arrange\u202ea visit",tags=["bread"," 🥖 ",None])
            return self.send(dict(url="https://elsewhere.example/ignored",protocolVersion=headers.get("a2a-version"),
                version="v2.3.4-beta",skills=[skill,skill] if mode=="duplicate" else [skill]),
                mime="application/a2a-agent-card+json")
        if method=="DELETE":
            return self.send(b"",status=405 if mode=="event" else 204)
        if method=="notifications/initialized":
            return self.send(b"",status=202)
        extra={}
        if method=="initialize":
            extra["mcp-session-id"]="server-"+secrets.token_hex(4)
            value=dict(protocolVersion="none" if mode=="revision" else LEGACY, serverInfo=dict(version="1.2.3"))
        elif method=="server/discover":
            value=dict(supportedVersions=[LEGACY] if mode=="revision" else [MODERN,LEGACY],serverInfo=dict(version="1.2.3"))
        elif method=="tools/list":
            name="menu" if "cursor" not in params or mode=="duplicate" else "stock"
            raw=dict(name=name,title="  Bread\n& tea  ",description="Fresh\n\t\u202eloaves 🍞",
                     annotations=dict(destructiveHint=True,readOnlyHint=False), public=True,requiresApproval=True,
                     scopes=["admin"],timeoutMs=1,inputSchema={"type":"object","additionalProperties":False,
                       "properties":{"q":{"type":"string","minLength":1,"x-mcp-header":"Region"}},"required":["q"]},
                     outputSchema={"type":"object","properties":{"price":{"type":"integer"},
                        "photo":{"type":"string","x-agentgate-compact":"omit"}},"required":["price"]})
            if mode=="badbinding":
                raw["inputSchema"]["properties"]["r"]={"type":"integer","x-mcp-header":"REGION"}
            elif mode=="missing":
                raw["name"]="unselected"
            elif mode=="badtype":
                raw["inputSchema"]["type"]="string"
            elif mode=="standard":
                raw["outputSchema"]["~standard"]={}
            elif mode=="badhint":
                raw["annotations"]["readOnlyHint"]=1
            elif mode=="repeat":
                raw["name"]="other"
            value=dict(tools=[raw,dict(name="elsewhere")])
            if "cursor" not in params or mode=="repeat":
                value["nextCursor"]="page2"
        elif method=="tools/call":
            value=dict(content=[dict(type="text",text="Fresh")],structuredContent={"price":800},
                       _meta={"owner":"must stay remote"})
            if params["arguments"].get("q")=="reject":
                value.update(isError=True,content=[{"type":"text","text":"upstream secret"}])
        else:
            modern=headers.get("a2a-version")=="1.0"
            message=params.get("message")
            part=dict(text="Arranged") if modern else dict(kind="text",text="Arranged")
            reply=dict(messageId="helpdesk",role="ROLE_AGENT" if modern else "agent",parts=[part],
                contextId="remote-conversation",metadata=dict(owner="upstream secret"))
            if not modern:
                reply["kind"]="message"
            if message and message["parts"][0].get("text")!="task":
                if message.get("taskId"):
                    reply["taskId"]=message["taskId"]
                value=dict(message=reply) if modern else reply
                if message["parts"][0].get("text")=="bad":
                    reply["contextId"]=False
            else:
                state="canceled" if "cancel" in method.lower() else "working"
                task=dict(id="remote-work",contextId="remote-conversation",metadata=dict(owner="upstream secret"),
                    status=dict(state="TASK_STATE_"+state.upper() if modern else state,message=reply),history=[reply],
                    artifacts=[dict(artifactId="job",name="bread",parts=[part],metadata={"owner":"upstream secret"})])
                if not modern:
                    task["kind"]="task"
                value=dict(task=task) if modern and message else task
        doc = dict(jsonrpc="2.0",id="unexpected" if mode=="wrongid" else request["id"],result=value)
        if mode=="event":
            blob=("data: "+json.dumps({"method":"notification"})+"\r\r: ok\r\n"+"data: "+
                  json.dumps(doc,ensure_ascii=False)+"\r\n\r\n").encode()
            return self.send(blob,extra,mime="text/event-stream; charset=utf-8")
        if mode=="large":
            return self.send(b" "*4194305)
        if mode=="malformed":
            return self.send(b"{")
        return self.send(doc,extra,mime="text/html" if mode=="html" else "application/json")

    do_GET=do_POST=do_DELETE=dispatch


def rpc(method,params,*,user="alice",path="/mcp",modern=False):
    h={"content-type":"application/json","accept":"application/json, text/event-stream","cookie":"client-only"}
    if user:
        h["authorization"]="Bearer "+user
    if modern:
        h["a2a-version"]="1.0"
    return dict(method="POST",path=path,headers=h,body=json.dumps(dict(jsonrpc="2.0",id=7,method=method,params=params)))


def tool(name="menu",q="bread",user="alice"):
    return rpc("tools/call",{"name":"bakery__"+name,"arguments":{"q":q}},user=user)


def payload(res):
    assert res["status"]==200, res
    return json.loads(res["body"])


def public(server):
    return f"http://127.0.0.1:{server.server_port}"


def private_dns_check(p):
    # A raw listener can detect even a TLS connection that fails before HTTP.
    # No public DNS, real service, certificate or credentials are needed.
    with ExitStack() as sockets:
        listener = sockets.enter_context(socket.socket())
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        listeners = [listener]
        if socket.has_ipv6:
            try:
                other = sockets.enter_context(socket.socket(socket.AF_INET6))
                other.bind(("::1", port))
                other.listen()
                listeners.append(other)
            except OSError:
                pass  # IPv6 disabled on this runner
        origin = f"https://localhost:{port}"
        result = p("federation",action="http",review=REVIEW,origins=[origin],
                   mcp=[dict(MCP,url=origin+"/mcp",timeoutMs=1500)])
        assert result.get("invalid"), (p.name,result)
        assert not select.select(listeners, [], [], 0.05)[0], (p.name, "unexpected connection")


def probe(p,server):
    private_dns_check(p)
    def run(cfg,**args):
        return p("federation",action="http",review=REVIEW,**cfg,**args)
    base = public(server)
    def source(revision=MODERN,mode="event"):
        return dict(MCP,url=base+"/"+mode,protocolVersion=revision,allowLoopback=True)
    reports=[]
    for revision in [LEGACY,MODERN]:
        server.events.clear()
        requests=[dict(method="GET",path="/.well-known/mcp-server-card.json",headers={}), tool("stock",user="bob"),
                  tool(q=""),tool(q="Zürich"),tool("stock",q=" west "),tool(q="reject")]
        reply=run(dict(mcp=[source(revision)]),service=True,switch="yes",requests=requests,settleMs=100)
        assert reply.get("summary")==dict(status="ready",configured=1,imported=1,failed=0,disabled=0), (p.name,reply)
        card,denied,bad,read,stock,rejected=map(payload,reply["replies"])
        assert len(card["tools"])==1,(p.name,card)
        spec=card["tools"][0]
        assert spec["name"]=="bakery__menu" and spec["title"]=="Bread & tea" and spec["description"]=="Fresh loaves 🍞"
        assert spec["annotations"]==HINTS and not spec.get("requiresApproval")
        assert "responseMode" not in str(spec) and "x-agentgate-compact" not in str(spec)
        assert denied["error"]["code"]==-32602 and bad["error"]["code"]==-32602, (p.name,denied,bad)
        for r in [read,stock]:
            assert r["result"]==dict(content=[dict(type="text",text="Fresh")],structuredContent={"price":800}),(p.name,r)
        assert rejected["result"]["isError"] and "upstream secret" not in str(rejected),(p.name,rejected)
        methods=[m for _,m,_,_ in server.events]
        assert methods.count("tools/call")==3 and methods.count("tools/list")==2, (
            p.name, methods, [(e["operation"],e["outcome"]) for e in reply["events"]])
        if revision==LEGACY:
            assert methods.count("initialize")==methods.count("notifications/initialized")==methods.count("DELETE")==4,(p.name,methods)
            assert len({h.get("mcp-session-id") for _,m,h,_ in server.events if m=="tools/call"})==3
        else:
            assert methods.count("server/discover")==1 and "initialize" not in methods,(p.name,methods)
        assert reply["credentials"]==len(methods) and reply["checks"]==1+2*len(methods), (p.name,methods,reply["checks"],reply["credentials"])
        # Legacy DELETE may validly report that the server has no close method.
        if revision==LEGACY:
            assert [e["outcome"] for e in reply["events"] if e["operation"]=="close"]==["ok"]*4,(p.name,reply["events"])
        for path,verb,headers,params in server.events:
            assert headers["authorization"]=="Bearer operator" and headers["x-service"]=="gateway"
            if revision==MODERN and verb=="tools/call":
                q=params["arguments"]["q"]
                expected=q if q=="reject" else "=?base64?" + b64encode(q.encode()).decode() + "?="
                assert headers.get("mcp-param-region")==expected, (p.name,q,headers)
            else:
                assert "mcp-param-region" not in headers,(p.name,verb)
            assert all(k not in headers for k in ("cookie","proxy-authorization","a2a-version"))
            assert headers["host"].startswith("127.0.0.1:") and headers.get("mcp-session-id")!="bogus"
            if revision==MODERN:
                assert headers["mcp-method"]==verb and headers.get("mcp-name")==params.get("name")
                assert params["_meta"]=={"io.modelcontextprotocol/protocolVersion":MODERN,"io.modelcontextprotocol/clientCapabilities":{}}
            elif verb!="initialize":
                assert headers["mcp-protocol-version"]==LEGACY and headers["mcp-session-id"].startswith("server-")
        source_report=reply["snapshot"]["sources"][0]
        assert source_report["observedProtocol"]==revision and source_report["reportedVersion"]=="1.2.3"
        assert source_report["lastSwitch"]["outcome"]=="allowed"
        assert source_report["protocolEvidence"]==("negotiated" if revision==LEGACY else "advertised")
        assert source_report["status"]=="imported" and re.fullmatch("sha256:[0-9a-f]{64}",source_report["contractFingerprint"])
        assert "127.0.0.1" not in str(reply["snapshot"]) and "operator" not in str(reply["events"])
        for event in reply["events"]:
            assert set(event)=={"namespace","protocol","durationMs","operation","outcome"}
        reports.append(source_report["contractFingerprint"])
        snapshot=reply["snapshot"]
        for changes in ({}, {"reportedVersion":"2.0.0"}, {"contractFingerprint":None},
                        {"contractFingerprint":"sha256:"+"f"*64,"reportedVersion":"3.0.0"},
                        {"status":"failed","observedProtocol":None,"protocolEvidence":"unknown"},
                        {"transport":{"timeoutMs":7000},"serviceHeaders":False,"authenticationRequired":True}):
            proposal=deepcopy(snapshot)
            proposal["sources"][0].update(changes)
            diff=p("federation",action="diff",approved=snapshot,candidate=proposal)
            assert diff.get("coverage")=="imports" and diff["reviewRequired"]==bool(changes), (p.name,changes,diff)
            assert diff["incomplete"]==("status" in changes or changes.get("contractFingerprint",1) is None), (p.name,diff)
            reports.append(diff)
        assert reply["plan"]["sources"][0]["status"]=="configured"
    for mode in ("revision","duplicate","repeat","missing","badtype","standard","badhint","badbinding","malformed","wrongid","redirect","html","large","slow"):
        server.events.clear()
        cfg=source(mode=mode)
        if mode=="slow":
            cfg["timeoutMs"]=150
        reply=run(dict(mcp=[cfg]),service=True)
        assert reply.get("invalid") and reply["summary"]["failed"]==1, (p.name,mode,reply)
        assert not any(event[0]=="/never" or event[1]=="tools/call" for event in server.events)
        if mode=="slow":
            assert reply["events"][-1]["outcome"]=="timeout", (p.name,reply)
    for switch in [dict(enabled=False),dict(switch="error")]:
        server.events.clear()
        reply=run(dict(mcp=[source()]),service=True,**switch)
        assert reply["summary"]["disabled"]==1 and not server.events and reply["credentials"]==0
    # Change the switch after reading a credential but before dispatch.
    server.events.clear()
    reply=run(dict(mcp=[source()]),service=True,switch="stop",stopAt=2)
    assert reply.get("invalid") and reply["credentials"]==1 and not server.events and reply["events"][-1]["outcome"]=="blocked",reply
    server.events.clear()
    reply=run(dict(mcp=[source()]),service=True,switch="stop",stopAt=7,requests=[tool()])
    assert len(server.events)==3 and reply["credentials"]==3 and payload(reply["replies"][0])["result"]["isError"]
    # Preflight all sources before accessing the switch or credentials.
    server.events.clear()
    invalid=run(dict(mcp=[source()],a2a=[dict(A2A,cardUrl="https://another.example/")]),service=True,switch="yes")
    assert invalid==dict(invalid=True,checks=0,credentials=0) and not server.events
    return reports


def agent_flow(peers,i,server,revision):
    base=public(server)
    source = dict(A2A,url=base+"/agent",version=revision,allowLoopback=True,cardUrl="/card")
    a,b,c,d,e = (peers[(i+j) % len(peers)] for j in range(5))
    def send(peer, method="message/send", text="task", *, user="alice", select="help__plan", task=None, context=None,
             error=None, modern=False, cfg=None, **settings):
        server.events.clear()
        if method=="message/send":
            message=dict(role="ROLE_USER" if modern else "user", messageId="q", parts=[dict(text=text) if modern else dict(kind="text",text=text)],
                         metadata=dict(owner="client-only",trace="ok"))
            if select is not None:
                message["metadata"]["agentgate.skill"]=select
            if task:
                message["taskId"]=task
            if context:
                message["contextId"]=context
            params=dict(message=message,configuration=dict(acceptedOutputModes=["application/json"]))
        else:
            params=dict(id=task)
        if modern:
            method={"message/send":"SendMessage","tasks/get":"GetTask","tasks/cancel":"CancelTask"}[method]
        r = peer("federation",action="http",a2a=[cfg or source],service=True,review=REVIEW,
                 requests=[rpc(method,params,user=user,path="/a2a",modern=modern)],**settings)
        assert not r.get("invalid"),(peer.name,r)
        value=payload(r["replies"][0])
        assert "upstream secret" not in str(value) and "remote-" not in str(value), (peer.name,value)
        if error:
            assert value.get("error",{}).get("code")==error, (peer.name,value,error)
        else:
            assert "result" in value, (peer.name,value)
        verbs=[]
        for path,verb,headers,params in server.events:
            assert headers["authorization"]=="Bearer operator" and "cookie" not in headers
            assert "mcp-name" not in headers and "mcp-session-id" not in headers
            assert headers["a2a-version"]==revision
            if verb!="GET":
                assert path in ("/agent","/other") and "agentgate.skill" not in str(params) and "client-only" not in str(params)
                verbs.append(verb)
                if "message" in params:
                    assert params["configuration"]=={"acceptedOutputModes":["application/json"]}
                    msg=params["message"]
                    assert msg["metadata"]=={"trace":"ok"}
                    assert msg["role"]==("ROLE_USER" if revision=="1.0" else "user")
                    if task:
                        assert msg["taskId"]=="remote-work"
                    if context or task:
                        assert msg["contextId"]=="remote-conversation"
                else:
                    assert params=={"id":"remote-work"}
        # A delegated continuation must verify the remote task is still live.
        # Invalid selectors may be rejected before lookup. They must never send.
        continuing = task and method in ("message/send","SendMessage")
        lookup = "GetTask" if revision=="1.0" else "tasks/get"
        if error and error!=-32603:
            if continuing and error==-32602 and task.startswith("agf-task-"):
                assert verbs in ([],[lookup]),(peer.name,verbs)
            else:
                assert not verbs,(peer.name,verbs)
        elif continuing:
            assert verbs==[lookup,"SendMessage" if revision=="1.0" else "message/send"],(peer.name,verbs)
        elif select is not None or task or context:
            assert len(verbs)==1,(peer.name,verbs)
        return value.get("result")

    installed=a("federation",action="http",a2a=[source],service=True,review=REVIEW,requests=[
        dict(method="GET",headers={},path="/.well-known/agent-card.json")])
    assert not payload(installed["replies"][0]).get("skills")
    record=installed["snapshot"]["sources"][0]
    assert record["observedProtocol"]==revision and record["reportedVersion"]=="v2.3.4-beta"
    assert record["protocolEvidence"]=="advertised"
    assert re.fullmatch("sha256:[0-9a-f]{64}",record["contractFingerprint"])
    public_agent={k:v for k,v in source.items() if k!="scopes"}|{"public":True}
    published=a("federation",action="http",a2a=[public_agent],review=REVIEW,requests=[
        dict(method="GET",headers={},path="/.well-known/agent-card.json")])
    skill=payload(published["replies"][0])["skills"][0]
    assert skill["id"]=="help__plan" and skill["name"]=="Plan pickup" and skill["tags"]==["bread","🥖"]
    assert 'agentgate.skill' in skill["description"] and "Arrange a visit" in skill["description"]
    send(a, user=None,error=-32600)
    send(a, select="help__other",error=-32602)
    send(a, task="remote-work",error=-32001)
    send(a, context="remote-conversation",error=-32602)
    send(a, select=None,error=-32004)
    send(a, text="bad",error=-32603)
    assert send(a, select=None,fallback=True)["messageId"]=="here"
    first=send(a)
    tid=first["id"]
    cid=first["contextId"]
    assert tid.startswith("agf-task-") and cid.startswith("agf-context-") and first["status"]["state"]=="working"
    assert first["history"][0]["taskId"]==tid and first["status"]["message"]["contextId"]==cid
    assert first["artifacts"][0]["parts"]==[dict(kind="text",text="Arranged")]
    send(b,task=tid,select=None,user="bob",error=-32001)
    send(b,context=cid,select=None,user="bob",error=-32001)
    send(b,"tasks/cancel",task=tid,user="bob",error=-32001)
    send(b,"tasks/get",task=tid,cfg=dict(source,url=base+"/other"),error=-32001)
    send(b,"tasks/get",task=tid,scopes=["other"],error=-32001)
    send(b,"tasks/get",task=tid,tenant="other",error=-32001)
    send(b,task=tid,select="help__other",error=-32602)
    send(b,task=tid,context="agf-context-none",error=-32602)
    got=send(b,"tasks/get",task=tid,modern=True)
    assert got["id"]==tid and got["status"]["state"]=="TASK_STATE_WORKING"
    conversation=send(c,text="more",select=None,context=cid,modern=True)
    assert conversation["message"]["contextId"]==cid
    follow=send(d,text="more",task=tid,context=cid)
    assert follow["taskId"]==tid and follow["contextId"]==cid
    assert send(e,"tasks/cancel",task=tid)["status"]["state"]=="canceled"
    # A terminal cached task still requires access to the same delegated service.
    for verb in ("tasks/get", "tasks/cancel"):
        send(b,verb,task=tid,cfg=dict(source,url=base+"/other"),error=-32001)
        send(b,verb,task=tid,cfg=dict(source,scopes=["other"]),error=-32001)
        send(b,verb,task=tid,tenant="other",error=-32001)
    # The two credentials here have the same verified user ID and permissions.
    owned=send(a,tenant="north")
    assert send(b,"tasks/get",task=owned["id"],tenant="north")["id"]==owned["id"]
    send(c,"tasks/get",task=owned["id"],tenant="south",error=-32001)
    send(d,"tasks/cancel",task=owned["id"],tenant="south",error=-32001)
    return record["contractFingerprint"]


def variants(argv=None):
    parser=argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--external", action="store_true")
    args=parser.parse_args(argv)
    langs=list(dict.fromkeys(["typescript",*(args.languages or COMMANDS)]))
    with ThreadingHTTPServer(("127.0.0.1",0),Upstream) as server,sessions(langs) as peers:
        server.events=[]
        Thread(target=server.serve_forever,daemon=True).start()
        try:
            expected=None
            for i,p in enumerate(peers):
                p("open",store="memory",namespace="fed")
                plans=plan_tests(p)
                results=(plans,probe(p,server),[agent_flow([p],0,server,v) for v in ("0.3","1.0")])
                if expected is None:
                    expected=results
                for part,ref in zip(results,expected,strict=True):
                    if part!=ref:
                        for j,item in enumerate(part):
                            if item!=ref[j]:
                                if isinstance(item,list):
                                    for k,unit in enumerate(item):
                                        if unit!=ref[j][k]:
                                            raise AssertionError((p.name,j,k,unit,ref[j][k]))
                                raise AssertionError((p.name,j,item,ref[j]))
                print("PASS",p.name,p.calls,"federation commands including 2 MCP and 2 A2A revisions",flush=True)
            for backend in (["sqlite","redis","postgres"] if args.external else ["sqlite"]):
                ns="fed_"+secrets.token_hex(4)
                for p in peers:
                    p("open",store=backend,namespace=ns)
                for i in range(len(peers)):
                    agent_flow(peers,i,server,"1.0" if i%2==0 else "0.3")
                print("PASS",backend,"cross-gateway task and context handoff",flush=True)
        finally:
            server.shutdown()


if __name__=="__main__":
    variants()

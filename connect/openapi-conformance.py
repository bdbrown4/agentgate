"""Run the same OpenAPI import through each real MCP gateway and an isolated upstream."""
import copy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
from threading import Thread

from consumer import COMMANDS, sessions

HEADERS = {"content-type":"application/json","accept":"application/json, text/event-stream"}
API = {"openapi":"3.0.3","servers":[{"url":"https://unused.invalid"}],"components":{
    "parameters":{"size":{"name":"size","in":"query","required":True,"schema":{"type":"integer",
        "maximum":3,"exclusiveMaximum":True}}},
    "schemas":{"Order":{"type":"object","required":["title"],"properties":{
        "title":{"type":"string","title":"Drop \nextra \u202emarks","description":"Ask\r\n us"},
        "price":{"type":"number","nullable":True,"minimum":0,"exclusiveMinimum":True},
        "option":{"type":"array","items":{"type":"boolean","nullable":True}},
        "nullable":{"type":"string","nullable":True}},
        "example":{"type":"string","nullable":True}},
        "A/B~C":{"type":"string","enum":["ok"]}}
    },"paths":{
    "/menu/{id}":{"parameters":[{"in":"path","name":"id"},{"in":"query","name":"size","schema":{"type":"integer","maximum":100}}],
        "get":{"operationId":"search","summary":"Search\n for \u202e loaves","parameters":[
            {"$ref":"#/components/parameters/size"},
            {"name":"tag","in":"query","schema":{"type":"array","items":{"type":"string"}}},
            {"name":"opt","in":"query","schema":{"type":"boolean"}},
            {"name":"weird","in":"query","schema":{"$ref":"#/components/schemas/A~1B~0C"}},
            {"name":"Cookie","in":"header"},{"name":"Authorization","in":"header"},
            {"name":"Session","in":"cookie"},{"name":"X-HOST-CODE","in":"header"},{"name":"X-Trace","in":"header"}]}},
    "/menu/{id}.json":{"get":{"operationId":"omit"}},
    "/menu/admin":{"get":{"operationId":"omit"}},
    "/menu/detail":{"$ref":"#/components/pathItems/Details"},
    "/orders":{"post":{"operationId":"create","requestBody":{"required":True,"content":{
        "application/json":{"schema":{"$ref":"#/components/schemas/Order"}}}}},
        "delete":{"operationId":"remove"}},
    "/private":{"get":{"operationId":"private"}},
    "/status":{"get":{"operationId":"unavailable"}},
    "/move":{"get":{"operationId":"redirect"}},
    "/daily/all":{"get":{}},
    }}


class Api(BaseHTTPRequestHandler):
    def do_GET(self):
        body = self.rfile.read(int(self.headers.get("Content-Length","0"))).decode()
        self.server.events.append((self.command,self.path,body,{k.lower():v for k,v in self.headers.items()}))
        status = 409 if self.path.endswith("/status") else 307 if self.path.endswith("/move") else 200
        self.send_response(status)
        if status == 307:
            self.send_header("location","/unexpected")
        self.end_headers()
        self.wfile.write(b"Unavailable" if status != 200 else b'{"ok":true}')
    do_DELETE = do_POST = do_GET

    def log_message(self,*args):
        pass


def request(name=None, args=None, *, member=True):
    headers = {"authorization":"Bearer agent-key","cookie":"client=test"} if member else {}
    if not name:
        return dict(method="GET",path="/.well-known/mcp-server-card.json",headers=headers)
    rpc = dict(jsonrpc="2.0", id=9, method="tools/call", params=dict(name=name, arguments=args or {}))
    return dict(method="POST",path="/mcp",headers={**HEADERS,**headers}, body=json.dumps(rpc))


def check_request_schema(p, server, call):
    """Judge the request on the wire, including denials before any HTTP dispatch."""
    def rejected(result):
        assert isinstance(result, dict) and not server.events, (p.name, result, server.events)
        assert "error" in result or result.get("result", {}).get("isError"), (p.name, result)

    def post(operation):
        return {"openapi": "3.1.1", "paths": {"/orders": {"post": {"operationId": "place", **operation}}}}

    def payload(schema, media="application/json"):
        return {"requestBody": {"required": True, "content": {media: {"schema": schema}}}}

    # A string containing JSON is a string, even when the schema omits type.
    doc = post(payload({"properties": {"title": {"type": "string"}}}))
    text = '{"title":"tea"}'
    reply = call(doc, name="place", args={"body": text})
    assert len(server.events) == 1 and json.loads(server.events[0][2]) == text, (p.name, reply, server.events)

    for doc in [
        {"swagger": "2.0", "paths": {}},
        post({"parameters": [{"in": "formData", "name": "file"}]}),
        post({"parameters": [{"$ref": "#/components/parameters/missing"}]}),
        post({"requestBody": {"$ref": "#/components/requestBodies/missing"}}),
        *(post(payload({}, media)) for media in ("text/plain", "multipart/form-data", "application/x-www-form-urlencoded")),
    ]:
        assert call(doc) == "invalid", (p.name, doc)

    reserved = ("Host", "Content-Length", "Transfer-Encoding", "Connection")
    doc = post({
        "parameters": [{"$ref": "#/components/parameters/%7Btenant%7D"},
                       {"in": "query", "name": "never", "schema": {"$ref": "#/components/schemas/Denied"}},
                       *({"in": "header", "name": name} for name in reserved)],
        "requestBody": {"$ref": "#/components/requestBodies/Order%20info"},
    })
    media = "application/merge-patch+json"
    doc["components"] = {
        "parameters": {"{tenant}": {"in": "query", "name": "tenant", "required": True,
                                    "schema": {"$ref": "#/components/schemas/Any"}}},
        "requestBodies": {"Order info": payload({"$ref": "#/components/schemas/Row"}, media)["requestBody"]},
        "schemas": {
            "Any": True, "Denied": False,
            "Amount": {"type": "integer", "minimum": 1, "maximum": 10},
            "Row": {"type": "object", "required": ["id", "amount"], "properties": {
                "id": {"type": "integer", "readOnly": True},
                "amount": {"$ref": "#/components/schemas/Amount", "minimum": 3, "maximum": 30},
            }},
        },
    }
    tools = call(doc, sensitive=True)
    assert isinstance(tools, dict) and "place" in tools, (p.name, tools)
    schema = tools["place"]["inputSchema"]
    assert set(schema["required"]) == {"tenant", "body"}, (p.name, schema)
    assert set(schema["properties"]) == {"tenant", "never", "body"}, (p.name, schema)
    row = schema["properties"]["body"]
    assert "id" not in row["properties"] and row["required"] == ["amount"], (p.name, row)

    args = {"tenant": "store", "body": {"amount": 5}}
    reply = call(doc, name="place", args=args)
    assert len(server.events) == 1, (p.name, reply)
    method, path, data, headers = server.events[0]
    assert (method, path, json.loads(data)) == ("POST", "/api/orders?tenant=store", args["body"]), (p.name, server.events)
    assert headers["content-type"].split(";")[0] == media, (p.name, headers)
    assert headers["host"] == f"127.0.0.1:{server.server_port}", (p.name, headers)
    for override in ({"never": "x"}, {"body": {"amount": 5, "id": 2}}, {"body": {"amount": 5, "id": None}},
                     {"body": {"amount": 11}}, {"body": {"amount": 2}}):
        rejected(call(doc, name="place", args={**args, **override}))

    # The property and its required entry can be on opposite sides of a
    # schema reference, including inside an array of requests.
    nested = post(payload({"type": "array", "items": {
        "$ref": "#/components/schemas/Entry", "required": ["id", "name"],
    }}))
    nested["components"] = {"schemas": {"Entry": {
        "type": "object", "properties": {"id": {"readOnly": True}, "name": {"type": "string"}},
    }}}
    rows = [{"name": "Tea"}]
    reply = call(nested, name="place", args={"body": rows})
    assert len(server.events) == 1 and json.loads(server.events[0][2]) == rows, (p.name, reply, server.events)
    for row in ({"name": "Tea", "id": 3}, {}):
        rejected(call(nested, name="place", args={"body": [row]}))

    legacy = post(payload({"$ref": "#/components/schemas/Amount", "minimum": 3, "maximum": 30}))
    legacy.update(openapi="3.0.3", components={"schemas": {"Amount": doc["components"]["schemas"]["Amount"]}})
    reply = call(legacy, name="place", args={"body": 2})
    assert len(server.events) == 1 and json.loads(server.events[0][2]) == 2, (p.name, reply, server.events)
    rejected(call(legacy, name="place", args={"body": 11}))

    # Runtimes with exact integers may preserve the digits. Others must reject
    # before issuing a request. No runtime may silently choose a different ID.
    for key, location in (("id", "path"), ("cursor", "query"), ("X-ID", "header")):
        value = 123456789012345678
        path = "/items/{id}" if location == "path" else "/items"
        param = {"name": key, "in": location, "required": True, "schema": {"type": "integer"}}
        doc = {"openapi": "3.1.1", "paths": {path: {"get": {"operationId": "find", "parameters": [param]}}}}
        reply = call(doc, name="find", args={key: value}, allow_parse_rejection=True)
        if not server.events:
            rejected(reply)
            continue
        assert len(server.events) == 1, (p.name, reply, server.events)
        _, target, _, headers = server.events[0]
        actual = headers["x-id"] if location == "header" else target
        expected = {"header": str(value), "query": f"/api/items?cursor={value}", "path": f"/api/items/{value}"}
        assert actual == expected[location], (p.name, key, actual)


def exercise(p, server):
    p("open",store="memory",namespace="openapi")
    def call(doc=API, *, name=None,args=None,member=True,allow_parse_rejection=False,**settings):
        server.events.clear()
        r = p("openapi",doc=doc,endpoint=f"http://127.0.0.1:{server.server_port}/api/",
              **request(name, args, member=member), **settings)
        if r.get("invalid"):
            return "invalid"
        if allow_parse_rejection and r["status"] == 400:
            data = json.loads(r["body"])
            assert data.get("error", {}).get("code") == -32700, (p.name, data)
            return data
        assert r["status"] == 200, (p.name,r)
        data = json.loads(r["body"])
        if name:
            return data
        return {t["name"]:t for t in data["tools"]}
    tools=call()
    assert isinstance(tools,dict), (p.name,tools)
    properties=tools["search"]["inputSchema"]["properties"]
    assert len(tools)==7 and tools["remove"]["requiresApproval"]
    assert properties["size"]==dict(type="integer",exclusiveMaximum=3) and properties["weird"]["enum"]==["ok"]
    assert not {"Session","Cookie","Authorization"} & properties.keys()
    assert tools["search"]["description"]=="Search for loaves"
    assert tools["create"]["scopes"]==["api"] and "public" not in tools["create"]
    assert "get_daily_all" in tools
    assert "create" not in call(member=False)
    assert "Cookie" in call(sensitive=True)["search"]["inputSchema"]["properties"]
    assert call(implicit=True)=="invalid"
    assert call(raw=True,rename=True)["new_search"]["description"]==tools["search"]["description"]
    book = dict(title="slice",price=None,option=[True,None])
    for name,args,path in [
        ("search",dict(id="bread + tea",size=1,opt=False,tag=["x y","c&e"],**{"X-HOST-CODE":"ignored","X-Trace":"hi"}),
         "/api/menu/bread%20%2B%20tea?size=1&tag=x+y&tag=c%26e&opt=false"),
        ("search",dict(id="sourdough",size=2),"/api/menu/sourdough?size=2"),
        ("create",dict(body=book),"/api/orders"),("private",{},"/api/private"),
        ("unavailable",{},"/api/status")]:
        result=call(name=name,args=args)
        assert len(server.events)==1,(p.name,name,result,server.events)
        method,url,body,headers=server.events[0]
        assert url==path and method==("POST" if name=="create" else "GET"), (p.name,url,path)
        assert headers["authorization"]=="Bearer service-test" and headers["x-host-code"]=="host"
        assert "cookie" not in headers and "agent-key" not in str(headers)
        if args.get("X-Trace"): assert headers["x-trace"]=="hi"
        if name=="create": assert json.loads(body)==book and "application/json" in headers["content-type"]
        else: assert not body
        text=result["result"]["content"][0]["text"]
        if name=="unavailable":
            assert result["result"]["isError"] and text=="HTTP 409 Conflict\n\nUnavailable",(p.name,text)
        else: assert json.loads(text)==dict(ok=True)
    for value in ["", "admin","AdMiN","file.json","detail","..","a/b","a\\b","a%2Fb","\u0000"]:
        result=call(name="search",args=dict(id=value,size=1))
        assert not server.events and ("error" in result or result["result"]["isError"]), (p.name,value,result)
    for name,args,member in [("search",dict(id="a",size=3),True),("create",dict(body=book),False),
                              ("remove",{},True),("create",dict(body=dict(price=4)),True)]:
        result=call(name=name,args=args,member=member)
        assert not server.events and ("error" in result or result["result"]["isError"]),(p.name,result)
    result=call(name="redirect")
    assert len(server.events)==1 and ("error" in result or result["result"]["isError"])
    for param in [dict(style="matrix"),dict(allowReserved=True),dict(explode="yes"),dict(content={}),
                  dict(schema={"type":"object"}),dict(schema={"type":"array"},explode=False),
                  dict(schema={"type":"array","items":{"type":"object"}}),
                  dict(schema={"type":"number","exclusiveMinimum":True})]:
        doc={"openapi":"3.0.3","paths":{"/":{"get":{"parameters":[dict(name="extra",**{"in":"query"},**param)]}}}}
        assert call(doc)=="invalid",(p.name,param)
    assert call({"paths":{"/a":{"get":{"operationId":"same"},"post":{"operationId":"same"}}}})=="invalid"
    check_request_schema(p, server, call)
    variants=[]
    for version in ("3.0.0","3.1.1"):
        doc=copy.deepcopy(API)
        doc["openapi"]=version
        doc["paths"]["/menu/{id}"]["get"]["summary"]="a"*2047+"🍞"
        variants.append(call(doc))
    print("PASS",p.name,p.calls-1,"OpenAPI import, MCP policy and HTTP dispatch cases",flush=True)
    return [tools,*variants]


if __name__=="__main__":
    targets=list(dict.fromkeys(["typescript",*(sys.argv[1:] or COMMANDS)]))
    with ThreadingHTTPServer(("127.0.0.1",0),Api) as server, sessions(targets) as peers:
        server.events=[]
        worker=Thread(target=server.serve_forever,daemon=True)
        worker.start()
        try:
            expected=exercise(peers[0],server)
            for p in peers[1:]:
                for i,(actual,reference) in enumerate(zip(exercise(p,server),expected,strict=True)):
                    for k,v in reference.items():
                        assert actual[k]==v,(p.name,i,k,str([actual[k],v])[:1700])
        finally:
            server.shutdown()
            worker.join()

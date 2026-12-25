"""A first run from a clean directory, using only installed packages."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import tempfile
import time

from cli_peer import LANGUAGES, Peer

CONFIG = "agentgate.config.json"
ITEMS = [{"id":"kettle-01","name":"Stainless kettle","price":34},{"id":"pan-12","name":"12-inch skillet","price":49}]
ECHO = "Ben's Bread \\ Shop 🥖"
SAMPLE = dict(version=1,site=dict(name="My Company",url="https://example.com",description="What we do, in one line."),
              auth="if-set",starterTool="catalog",catalog=ITEMS,a2aSkill=False)
GUIDED = dict(version=1,site=dict(name=ECHO,url="https://bread.example",description="Ask a question."),
              auth="public",starterTool="echo",catalog=[],a2aSkill=True)
SECRET = secrets.token_hex(24)


def request(number, path, obj=None, auth=None):
    headers = {"Accept":"application/json, text/event-stream","Content-Type":"application/json"}
    if auth:
        headers["Authorization"] = "Bearer " + auth
    c = http.client.HTTPConnection("127.0.0.1",number,timeout=6)
    try:
        c.request("POST" if obj else "GET",path,json.dumps(obj) if obj else None,headers)
        r=c.getresponse()
        b=r.read()
        assert SECRET.encode() not in b
        if b.startswith((b"data:",b"event:")):
            b=next(line[5:].strip() for line in b.splitlines() if line.startswith(b"data:"))
        return r.status, b
    finally:
        c.close()


@contextmanager
def start(p,folder):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port=sock.getsockname()[1]
    config=p.folder/folder/CONFIG
    previous=config.read_bytes()
    if folder in ("one", "kitchen"):
        original=json.loads(previous)
        original["site"]["url"]=f"http://127.0.0.1:{port}"
        config.write_bytes(json.dumps(original).encode())
    with tempfile.TemporaryFile() as out:
        child=subprocess.Popen([*p.command,"serve","--portable",folder,"--port",str(port)],env=p.env,
                               cwd=p.folder,stdin=subprocess.DEVNULL,stdout=out,stderr=out)
        try:
            deadline=time.monotonic()+20
            while child.poll() is None and time.monotonic()<deadline:
                try:
                    if request(port,"/health")[0]==200:
                        break
                except OSError:
                    pass
                time.sleep(.1)
            else:
                raise AssertionError((p.language,folder,"startup failed"))
            yield port
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            config.write_bytes(previous)
            out.seek(0)
            assert SECRET.encode() not in out.read()


def serve(p,folder,auth=None):
    with start(p,folder) as number:
        def rpc(path,method,params,key=auth,status=200):
            code,body=request(number,path,dict(jsonrpc="2.0",id=1,method=method,params=params),key)
            assert code==status,(p.language,method,code)
            return json.loads(body)["result"] if code==200 else None
        if auth:
            rpc("/mcp","tools/list",{},None,401)
            rpc("/a2a","message/send",{},None,401)
            rpc("/mcp","tools/list",{},"bogus",401)
        names=[x["name"] for x in rpc("/mcp","tools/list",{})["tools"]]
        assert names==(["echo"] if folder=="guided" else ["search_products"]),names
        for data,expected in ([({"text":ECHO},ECHO)] if folder=="guided" else [
            ({"query":"KETTLE"},"kettle-01: Stainless kettle - $34"),({"query":"salt"},"No products match."),
            ({"query":""},"kettle-01: Stainless kettle - $34\npan-12: 12-inch skillet - $49")]):
            result=rpc("/mcp","tools/call",{"name":names[0],"arguments":data})
            assert result["content"]==[{"type":"text","text":expected}],(p.language,result)
        message={"kind":"message","role":"user","messageId":"q","parts":[{"kind":"text","text":"Hello"}]}
        assert rpc("/a2a","message/send",dict(message=message))["parts"][0]["text"]=="Thanks for the message."
        for path in ["/","/agents","/agents.md","/llms.txt","/.well-known/agent-card.json","/webmcp.js"]:
            status,body=request(number,path)
            assert status==200,(p.language,path,status)
            if path=="/.well-known/agent-card.json" and folder=="guided":
                assert json.loads(body)["skills"][0]["name"]==ECHO
            if folder=="locked" and path!="/.well-known/agent-card.json":
                assert b"search_products" not in body,(p.language,path)
        if not auth and folder in ("one", "kitchen"):
            report=p.command_line("doctor",f"http://127.0.0.1:{number}","--json","--expect-tools",names[0],
                                  "--disable","ucp")
            body=json.loads(report.stdout)
            assert report.returncode==0 and body["toolCalls"]==0 and not body["summary"]["fail"], (
                p.language, report.returncode, [r["id"] for r in body["checks"] if r["status"]=="fail"])
            assert body["handshake"]["protocolVersion"]


def checks(p):
    def run(*args,stdin="",code=0):
        result=p.command_line(*args,stdin=stdin.encode(),private=SECRET.encode())
        assert result.returncode==code, (p.language,p.runs,args,result.returncode,result.stdout[-300:],result.stderr[-200:])
        return result.stdout.decode()
    for cmd in ["help","--help"]:
        h=run(cmd)
        for name in ["connect","init","check","simulate","serve","doctor","baseline","registry","governance","efficiency","operations-migrate"]:
            assert name in h, (p.language,name)
    assert re.search(r"\d+\.\d+\.\d+",run("--version"))
    run("check","--portable",code=1)
    run("simulate","--portable",code=1)
    run("init","--portable","one")
    cfg=p.folder/"one"/CONFIG
    assert json.loads(cfg.read_bytes())==SAMPLE
    run("init","--portable","one",code=1)
    assert "placeholder" in run("check","--portable","one",code=1)
    sim=run("simulate","--portable","one")
    for literal in ["MCP initialize","MCP tools/list","MCP tools/call search_products","A2A agent card",
                    "MCP 2026-07-28 server/discover","A2A message/send"]:
        assert literal in sim, (p.language,sim)
    run("init","--portable","guided","--guided",stdin=f"{ECHO}\nhttps://bread.example\nAsk a question.\nn\necho\ny\n")
    file=p.folder/"guided"/CONFIG
    assert json.loads(file.read_bytes())==GUIDED, (p.language,file.read_bytes())
    # Portable mode must not import local code even when the original config also exists.
    (p.folder/"guided"/"agentgate.config.ts").write_text("throw new Error('unexpected execution')\n",encoding="utf8")
    report=run("check","--portable","guided")
    assert "echo (public)" in report and "No problems found" in report
    assert "MCP tools/call echo" in run("simulate","--portable","guided")
    run("init","--portable","guided","-g",code=1)
    assert json.loads(file.read_bytes())==GUIDED
    run("init","--portable","locked","-g",stdin="Test Shop\nhttps://shop.example\n\n")
    assert json.loads((p.folder/"locked"/CONFIG).read_bytes())==dict(SAMPLE,site=dict(name="Test Shop",url="https://shop.example",description=""),auth="required")
    run("check","--portable","locked",code=1)
    run("init","--portable","empty","-g",stdin="Test Shop\nhttps://shop.example\n\nn\nnone\nn\n")
    assert "no MCP tools" in run("check","--portable","empty",code=1)
    run("simulate","--portable","empty",code=1)
    for args in [("serve","one","--port","-1"),("serve","one","--host","invalid.invalid"),
                 ("check","one","--port","123"),("init","--something"),("init","one","two")]:
        run(*args,"--portable",code=1)
    with ThreadPoolExecutor(2) as pool:
        outcomes=list(pool.map(lambda _:p.command_line("init","--portable","race").returncode,range(2)))
    assert sorted(outcomes)==[0,1]
    assert json.loads((p.folder/"race"/CONFIG).read_bytes())==SAMPLE
    serve(p,"one")
    # Read the exact documented JSON and exercise it with every installed CLI.
    docs = Path(__file__).resolve().parents[1] / "docs/native-cli.md"
    [example] = re.findall(r"^```json\n(.*?)^```$", docs.read_text(encoding="utf-8"), re.M | re.S)
    run("init", "--portable", "kitchen")
    (p.folder / "kitchen" / CONFIG).write_text(example, encoding="utf-8")
    assert "No problems found" in run("check", "--portable", "kitchen")
    assert "No products match." in run("simulate", "--portable", "kitchen")
    serve(p, "kitchen")
    p.env.update(AGENT_API_KEY=SECRET)
    assert "search_products (scopes: starter:read)" in run("check","--portable","locked")
    run("simulate","--portable","locked",code=1)
    serve(p,"guided")
    serve(p,"locked",SECRET)
    serve(p,"one",SECRET)
    for item in [dict(GUIDED,version=2),dict(GUIDED,auth=False),dict(GUIDED,auth="open"),dict(GUIDED,a2aSkill=0),
                 dict(GUIDED,site={"name":"Store","url":"https://user:pass@bread.example"}),
                 dict(GUIDED,catalog=[*ITEMS,*ITEMS]),dict(GUIDED,catalog=[dict(ITEMS[0],price=-1)]),
                 dict(GUIDED,command="bad"), dict(GUIDED,starterTool="unsupported"),dict(GUIDED,catalog=None),
                 dict(GUIDED,auth="required",key=SECRET),b'{',b'{}',b'[]',
                 json.dumps(GUIDED).replace('"auth":', '"auth":"required","auth":').encode()]:
        file.write_bytes(item if isinstance(item,bytes) else json.dumps(item).encode())
        run("check","--portable","guided",code=1)
    if p.language!="typescript":
        run("init","native")
        assert json.loads((p.folder/"native"/CONFIG).read_bytes())==SAMPLE
        run("check","native",code=1)
    print("PASS",p.language,p.runs,"starter commands and five isolated listener launches",flush=True)


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("languages",nargs="*")
    for lang in parser.parse_args().languages or LANGUAGES:
        assert lang in LANGUAGES
        with tempfile.TemporaryDirectory() as folder:
            peer=Peer(lang,Path(folder))
            if lang=="typescript" and os.environ.get("AGENTGATE_TEST_INSTALL"):
                peer.command[1]=str(Path(os.environ["AGENTGATE_TEST_INSTALL"])/"node_modules/@bdbrown4/agentgate/bin/agentgate.js")
            checks(peer)

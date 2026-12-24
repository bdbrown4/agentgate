"""Compare private policy evidence and redacted CLI output across all five SDKs."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import datetime
import json
from pathlib import Path
import sys
import tempfile
from cli_peer import Peer
from consumer import COMMANDS, sessions

LABELS = dict(deployment="do-not-log-this", release="r1")
D = [dict(tool="quote", effect="read", consent="none", testRef="cart.test"),
     dict(tool="reserve", effect="write", consent="application", testRef="buyer.test")]


def capture(peer, mode):
    labels = dict(LABELS, declarations=[] if mode=="empty" else D)
    result = peer("governance", action="capture", mode=mode, labels=labels)
    assert result["agentgate"] and datetime.fromisoformat(result["capturedAt"]).tzinfo
    result["capturedAt"] = "2026-10-01T20:15:00.123Z"
    result["agentgate"] = "1.0.0"
    assert "do-not-log-this" not in json.dumps(result["policy"]), peer.name
    if result["activity"]:
        window = result["activity"]
        assert window["startedAt"] <= window["endedAt"]
        assert window["counts"] == dict(request=1, tool_call=2, a2a_message=1, approval=1)
        window["startedAt"] = "2026-10-01T20:15:00.001Z"
        window["endedAt"] = result["capturedAt"]
    return result


def modified(original, path, value):
    row = r = deepcopy(original)
    parts = path.split(".")
    for k in parts[:-1]:
        row = row[int(k) if k.isdigit() else k]
    key = parts[-1]
    if value is ...:
        del row[key]
    else:
        row[key] = value
    return r


def cases(all_reports):
    empty, r, dynamic, all_tools, legacy = all_reports
    for data in all_reports:
        yield data, None, True
        yield r, data, data == r
    yield r, dict(r, release="r2", activity=None, agentgate="4.0.0"), True
    yield r, dict(r, deployment="different"), None
    reversed_rows = deepcopy(r)
    policy = reversed_rows["policy"]
    policy["tools"].reverse()
    policy["tools"][0]["scopes"].reverse()
    reversed_rows["declarations"].reverse()
    yield r, reversed_rows, True
    for path, value in (
        ("policy.tools.0.owner", "p"), ("policy.tools.0.consistent",False),
        ("policy.tools.0.readOnlyHint", True), ("policy.tools.2.scopes", ["a"]),
        ("policy.browser.corsWildcard", False), ("policy.approvals.ttlMs", 0), ("policy.hooks.audit", False),
        ("policy.quota", None), ("policy.resources", []), ("policy.skills", []), ("policy.prompts", []),
        ("declarations.0.effect", "delete"), ("declarations.0.consent", "unknown"),
    ):
        result = modified(r, path, value)
        yield r, result, False
        yield result, None, not path.endswith("consistent")
    for path, value in (
        ("schemaVersion", True), ("schemaVersion", 2), ("agentgate", "a\n"), ("release", "a"*129),
        ("deployment","https://do-not-log-this"),("capturedAt","2026-02-29T00:00:00.000Z"),
        ("capturedAt","2026-01-01T00:00:00.00Z"), ("policy.extra", True),
        ("policy.authentication.oauth", 1), ("policy.transport.mcp", ...),
        ("policy.transport.a2aScopes", ["tasks","tasks"]), ("policy.tools", [r["policy"]["tools"][0]]*2),
        ("policy.tools.1.scopes", ["q"]), ("policy.tools.1.access", "legacy"),
        ("policy.tools.0.approval", "none"), ("policy.tools.1.approval", "conditional"),
        ("policy.tools.0.readOnlyHint","yes"), ("policy.tools.2.scopes",[]),
        ("policy.tools.2.scopes",["a","a"]), ("policy.tools.2.name", "name!\n"),
        ("policy.tools.2.titleDigest", "#"+"G"*64), ("policy.approvals",None),
        ("policy.resources.0.id", "doc://do-not-log-this"), ("policy.quota.max",1.5),
        ("policy.quota.windowMs",9007199254740992),("policy.authentication.authenticators", -1),
        ("declarations.0.effect", "other"),("declarations.0.tool","unknown"),
        ("declarations.0.testRef","https://do-not-log-this"), ("activity.counts.request",-1),
        ("activity.startedAt","2026-10-02T20:15:00.123Z"),("activity.endedAt","2026-10-01T25:15:00.000Z"),
        ("activity.source","third party"),("limitations.businessEffects","guaranteed"),
    ):
        yield modified(r, path, value), None, None


def read(peer, args):
    results=[]
    for i,(old,new,ok) in enumerate(args):
        result=peer("governance",action="read",report=old,**({"next":new} if new is not None else {}))
        if ok is None:
            assert result is None, (peer.name,i,result)
        else:
            assert result and result["ok"] is ok, (peer.name,i,ok,result)
            assert not any(k in json.dumps(result) for k in ("do-not-log-this","shop:","buyer.test")), (peer.name,i)
        results.append(result)
    return results


def cli_test(name,reports,results):
    with tempfile.TemporaryDirectory(prefix="policy-") as d:
        runner=Peer(name,d)
        a,b=Path(d,"do-not-log-this.json"),Path(d,"b.json")
        checks=list(cases(reports))
        for i in (0, 2, 5, 8, 11, 12, 15, 16, len(checks)-1):
            left,right,ok=checks[i]
            a.write_text(json.dumps(left),encoding="utf-8-sig")
            if right:
                b.write_text(json.dumps(right),encoding="utf-8")
            args=["diff",a.name,b.name,"--json"] if right else ["summary",a.name]
            child=runner.command_line("governance",*args)
            assert child.returncode==(2 if ok is None else 0 if ok else 1), (name,i,child.returncode,child.stderr[:160])
            if ok is None:
                assert child.stderr and not child.stdout
            else:
                assert json.loads(child.stdout)==results[i],(name,i)
        for bad in (b'"\xff"',b"null"+b" "*(4<<20),b'{"do-not-log-this":1}',b""):
            a.write_bytes(bad)
            r=runner.command_line("governance","summary",a.name)
            assert r.returncode==2 and not r.stdout and r.stderr
        for args in (["summary","."],["diff",a.name],["summary","-"],["summary","https://do-not-log-this"],
                     ["summary","//example/file"],["summary","file:test"],["export",a.name]):
            r=runner.command_line("governance",*args)
            assert r.returncode==2 and not r.stdout and r.stderr
        print("PASS",name,runner.runs,"offline governance CLI checks",flush=True)


if __name__=="__main__":
    cli="--api-only" not in sys.argv
    targets=[k for k in sys.argv[1:] if k!="--api-only"] or list(COMMANDS)
    with sessions(list(dict.fromkeys(["typescript",*targets]))) as peers:
        for peer in peers:
            peer("open",store="memory",namespace="policy")
            found=[capture(peer,mode) for mode in ("empty","listed","dynamic","all","legacy")]
            if peer.name=="typescript":
                reference=found
                checks=list(cases(reference))
                expected=read(peer,checks)
            else:
                for i,(obs,exp) in enumerate(zip(found,reference,strict=True)):
                    assert obs==exp,(peer.name,i,[k for k in obs["policy"] if obs["policy"][k]!=exp["policy"][k]])
                actual=read(peer,checks)
                for i,(obs,exp) in enumerate(zip(actual,expected,strict=True)):
                    assert obs==exp,(peer.name,i,obs,exp)
            print("PASS", peer.name, len(checks), "governance cases, 5 captures",flush=True)
    if cli:
        with ThreadPoolExecutor(max_workers=len(targets)) as pool:
            list(pool.map(lambda k: cli_test(k,reference,expected),targets))

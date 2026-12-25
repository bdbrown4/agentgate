"""Verify custom routes, conditional identity and browser policy through real published APIs."""
import sys
from consumer import COMMANDS, sessions

READER = "https://reader.example"
SITE = "https://review.example"
PATHS = {
    "/api/health": (True, False), "/api/mcp/": (True, False), "/api/a2a": (True, False),
    "/api/webmcp.js": (True, True), "/api/llms.txt/": (True, True),
    "/api/.well-known/mcp-server-card.json": (True, True), "/api/mcp/server-card": (True, True),
    "/api/stock/today": (True, False), "/api/notice/": (True, True),
    "/api/notice?p=1": (True, False), "/api/report": (True, True),
    "/api/v1/items": (True, False), "/api/v1": (False, False),
    "/report": (False, False), "/api/other": (False, False),
}


def cases(origins, private):
    for method in ("GET", "HEAD"):
        for path, label, headers in (
            ("notice/", "shared", {}), ("stock/today", "first" if method == "GET" else "shadowed", {}),
            ("v1/items", "any", {}), ("report", "private", {"X-Api-Key": "read"}),
        ):
            yield method, path, headers, 200, label
        yield method, "report", {}, 401, ""
        yield method, "report", {"Authorization": "Bearer invalid"}, 401, ""
        yield method, "unknown", {}, 404, ""
    yield "DELETE", "v1/other", {}, 200, "any"
    for host in ("REVIEW.example:443", "review.example.", "review.example:444", "elsewhere.example"):
        for method in ("GET", "HEAD", "DELETE", "POST", "OPTIONS"):
            yield method, "mcp///", {"Host":host}, {"OPTIONS":204, "HEAD":404}.get(method,401) if host=="REVIEW.example:443" else 403, ""
    for origin in (SITE, READER, "https://other.example", READER+"/", "null", READER+".", READER.upper(), ""):
        headers = {"Origin": origin} if origin else {}
        allow = not origin or origin in origins or origin == SITE
        for extra in ({}, {"Access-Control-Request-Method":"POST"},
                      {"Access-Control-Request-Private-Network":"true"},
                      {"Access-Control-Request-Private-Network":"true","Access-Control-Request-Method":"POST"}):
            for path in ("mcp/", "a2a", ".well-known/agent.json", ".well-known/agent-card.json", "notice"):
                yield "OPTIONS", path, headers | extra, 403 if not allow and path=="mcp/" else 204, ""
        yield "GET","mcp///",headers,401 if allow else 403,""
        yield "HEAD","notice",headers,200,"shared"


def check(p, origins, private):
    rows = list(cases(origins, private))
    calls = [dict(method=m, path="/api/"+path, headers=h) for m,path,h,_,_ in rows]
    result = p("routing", origins=origins, private=private, paths=list(PATHS), requests=calls)
    for path, pair in zip(PATHS, result["paths"], strict=True):
        assert PATHS[path] == tuple(pair), (p.name, path, pair)
    for (method, path, headers, status, label), r in zip(rows, result["replies"], strict=True):
        key = (p.name, method, path, origins, private, headers)
        h = r["headers"]
        assert r["status"] == status, (key, status, r)
        if label:
            assert h["x-renderer"] == label and (method=="HEAD" or r["body"]==label), (key, r)
        if method=="HEAD":
            assert not r["body"], (key, r)
        assert "access-control-allow-credentials" not in h, (key, r)
        origin = headers.get("Origin")
        pna = private and method=="OPTIONS" and origin in origins and origin and (
            "Access-Control-Request-Private-Network" in headers and "Access-Control-Request-Method" in headers)
        allow = "*" if "*" in origins and not pna else origin if origin in origins else None
        assert h.get("access-control-allow-origin") == (None if status==403 else allow), (key,r)
        assert h.get("access-control-allow-private-network") == ("true" if pna else None), (key, r)
        if status==403:
            assert h["cache-control"]=="no-store" and "origin" in h["vary"].lower(), (key,r)
        if status==204:
            required={"access-control-request-method","access-control-request-private-network"}
            if origins or path=="mcp/":
                required.add("origin")
            assert required.issubset(
                h["vary"].lower().replace(" ","").split(",")), (key,r)
            verbs = "POST, OPTIONS" if path=="a2a" else "GET, HEAD, OPTIONS" if path.startswith(".") else "GET, POST, DELETE, OPTIONS"
            assert h["allow"]==h["access-control-allow-methods"]==verbs and h["access-control-max-age"]=="86400", (key,r)
            fields = h["access-control-allow-headers"].split(", ")
            assert ("a2a-version" in fields) == (path in ("a2a", ".well-known/agent-card.json")), (key,r)
            if path=="mcp/":
                assert {"mcp-method", "mcp-name", "mcp-session-id", "mcp-protocol-version"} <= set(fields), (key,r)
    return len(calls)


def token_counts(p):
    total = 0
    for rich in (False, True):
        for counter in (False, True, 0, "bytes", 9007199254740991, -1, 9007199254740992):
            calls = [dict(method=m, path="/api/" + path, headers={"Accept": accept})
                     for path, accept in (("agents", "text/html"), ("agents", "text/markdown"),
                                          ("agents.md", "*/*"), ("llms.txt", "*/*"))
                     for m in ("GET", "HEAD")]
            replies = p("routing", origins=[], private=False, paths=[], rich=rich, counter=counter,
                        requests=calls)["replies"]
            total += len(replies)
            for i, (call, r) in enumerate(zip(calls, replies, strict=True)):
                key = p.name, rich, counter, call
                markdown = i >= 2
                bad = markdown and counter in (-1, 9007199254740992)
                assert r["status"] == (500 if bad else 200), (key, r)
                if i % 2:
                    assert not r["body"], (key, r)
                raw = replies[i - i % 2]["body"].encode("utf-8")
                assert raw, key
                if not markdown or counter is False or bad:
                    expect = None
                elif counter is True:
                    expect = str((len(raw) + 3) // 4)
                else:
                    expect = str(len(raw) + 7 if counter == "bytes" else counter)
                assert r["headers"].get("x-markdown-tokens") == expect, (key, expect, r)
    return total


if __name__ == "__main__":
    with sessions(sys.argv[1:] or COMMANDS) as peers:
        for peer in peers:
            peer("open", store="memory", namespace="routing")
            total=sum(check(peer, origins, private) for origins in ([],[READER],["*"],["*",READER]) for private in (False,True))
            print("PASS", peer.name, total, "requests covering custom documents, routing and browser policy,",
                  token_counts(peer), "guide token responses", flush=True)

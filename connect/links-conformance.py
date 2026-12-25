"""Check host-side discovery links, page rewrites and negotiation across installed SDKs."""
from itertools import product
import sys

from consumer import COMMANDS, sessions


def examples():
    raw = '</font,x.woff2>; rel=preload; as=font; crossorigin; title="Dense, \\"compact, yes\\"", </images>; title="rel=mcp"; rel=icon'
    for absolute, page, prior, subset in product([True,False], [None, {},
            {"markdownUrl":"/products/one.md?x=1&y=2","links":{"agents":"/help", "agentsMarkdown":"https://docs.example/page.md",
             "a2a":"/custom-a2a","mcp":"/tools"}}], [False,True], [False,True]):
        yield dict(absolute=absolute, **({"page":page} if page is not None else {}),
                   **(dict(link=raw, vary="Origin, accept, ORIGIN") if prior else {}),
                   **(dict(off=["a2a","llmsTxt"]) if subset else {}))
    yield dict(page={"markdownUrl":"/index.md"}, vary="Accept-Language, *", link='</api/mcp>; rel="MCP"; title="Existing"')
    yield dict(notice=dict(heading="Agents <'2'>",className='abc"def',siteName="Shop & roll"))
    yield dict(notice=dict(heading=""))
    yield dict(page={"links":{"mcp":"https://api.example/v2","agents":"/products/../guide"}})
    yield dict(page={"links":{"mcp":"bad"}},off=["mcp"])
    for url in ["bad", "//external.example", "https://a:b@example.org/guide", "data:invalid", "/a<b", '/"x', "/\rabc"]:
        yield dict(page={"links":{"agents":url}})
        yield dict(page={"markdownUrl":url})
    for accept in ["", "text/markdown", "text/markdown;q=0, */*", "text/*, text/markdown;q=.9",
                   "TEXT/MARKDOWN; q = 0.6, text/html;q=.5", "text/markdown;q=.4000",
                   "text/markdown;q=.4,text/html;q=.4","text/markdown;q=0, text/markdown;q=1",
                   'text/html;title="foo, text/markdown";q=0.4', 'text/markdown;p="a,b;q=0";q=0.3',
                   'text/markdown;p="a\\",b";q=0.3', "*/*","application/json"]:
        for method in ("GET","HEAD","POST"):
            yield dict(action="markdown", accept=accept, method=method, body="# Menu\n\n🥖 · 2.00",
                       headers={"Vary":"Origin","X-Demo":"yes"}, tokens=True)
    for fields in [dict(exact=99), dict(exact=-1),dict(tokens=False),dict(body=None),dict(body="")]:
        yield dict({"action":"markdown","accept":"text/markdown","method":"GET","body":"AgentGate",
                    "headers":{"vary":"*"}}, **fields)


def check_markdown_head(result, params):
    if params.get("method") == "HEAD" and "headers" in result:
        assert result["body"] == ""
        # A length on HEAD is optional, but must match the UTF-8 GET body.
        length = result["headers"].pop("content-length", None)
        assert length is None or length == str(len(params["body"].encode())), (params, length)


if __name__ == "__main__":
    targets = list(dict.fromkeys(["typescript", *(sys.argv[1:] or COMMANDS)]))
    with sessions(targets) as peers:
        for p in peers:
            p("open",store="memory",namespace="links")
        for i, params in enumerate(examples()):
            expected = peers[0]("links",**params)
            check_markdown_head(expected, params)
            if "headers" in expected and "again" in expected:
                assert expected["headers"] == expected["again"]
            if i < 24:
                assert "head" in expected, (i,expected)
            for p in peers[1:]:
                result = p("links",**params)
                check_markdown_head(result, params)
                if result != expected:
                    diff = next(k for k in dict.fromkeys([*expected,*result]) if result.get(k) != expected.get(k))
                    raise AssertionError((p.name,i,diff,result.get(diff),expected.get(diff)))
        print("PASS", i+1, "host link, header merge, notice, rewrite and content negotiation cases across", *targets)

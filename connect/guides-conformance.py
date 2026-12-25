"""Compare anonymous tool descriptions and each full guide with the TypeScript tarball."""
from itertools import product
import difflib
import sys
from consumer import COMMANDS, sessions


def examples():
    tools = [
        dict(name="quote_cart",title="Quote <basket>",description="Use quantity & [item](https://shop.example).\n## New",public=True),
        dict(name="hold",description="Needs _review_ with **staff**. A | B \u202e.\n![](x)",public=True,
             annotations={"title":"Hold  #1"},requiresApproval=True),
        dict(name="empty",description="",public=True),
        dict(name="read_secret",description="Secret",scopes=["admin"])]
    for off,base,rich,required in product([[],["mcp"],["llmsTxt","aiCatalog","a2a"],["mcp","a2a","aiCatalog","llmsTxt"]],
                                           ["/api",""], [True,False], [True,False]):
        yield dict(name="Buns & <rolls>",description="Test 'dough' and \"rye\"." if rich else "",
              basePath=base,required=required,off=off,tools=tools,
              guides=dict(agents=rich,agentsMarkdown=bool(base),llmsTxt=rich,
                          facts=[dict(title="Pickup \n policy",body="Please  confirm.")] if rich else []),
              extraFacts=[dict(title="Ask us",body="Cookie & <pie>")] if base else [],
              minimal=dict(name="Test",description="Try",links=[dict(title="Shop",url="https://shop.example",note="Online")])
                  if rich else dict(name="Tiny"))
    yield dict(name="Store",description="Catalog",basePath="/v2/api",required=False,off=[],
               tools=[dict(name="extra",public=True,description="a"*2047+"🥖end", title="x"*255+"🥖end")],
               guides=dict(agents=True,agentsMarkdown=True,llmsTxt=True),extraFacts=[],minimal=dict(name="Map"))


if __name__ == "__main__":
    targets=list(dict.fromkeys(["typescript",*(sys.argv[1:] or COMMANDS)]))
    with sessions(targets) as peers:
        for p in peers:
            p("open",store="memory",namespace="guides")
        for i,c in enumerate(examples()):
            expected=peers[0]("guides",**c)
            assert "read_secret" not in str(expected)
            if i==0:
                assert "needs approval" in expected["page"] and "needs approval" in expected["markdown"]
                assert "## New" not in expected["markdown"]
            for p in peers[1:]:
                result=p("guides",**c)
                for k,v in expected.items():
                    actual=result.get(k)
                    if v!=actual:
                        diff=list(difflib.unified_diff(actual.splitlines(keepends=True),v.splitlines(keepends=True),n=1)) if type(actual)==type(v)==str else []
                        raise AssertionError((p.name,i,k,("".join(diff) if diff else str([actual,v]))[:1550]))
        print("PASS",i+1,"public descriptions, legacy maps, HTML, Markdown and hosted guide cases across",*targets)

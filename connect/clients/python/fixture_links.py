from agentgate_connect import (AgentGateway, discovery_links, parse_link_header, agent_discovery_headers, agent_head_tags,
                               agent_notice, agent_robots_txt, catalog_link_tag, prefers_markdown, negotiate_markdown)
from fixture_approval import SITE
from starlette.requests import Request


async def run(c):
    try:
        if c.get("action") == "markdown":
            count = 0
            def render(_):
                nonlocal count
                count += 1
                return c["body"]
            req = Request(dict(type="http", method=c["method"], headers=[(b"accept", c["accept"].encode())]))
            tokens = (lambda _: c["exact"]) if "exact" in c else c.get("tokens", False)
            res = await negotiate_markdown(req, render, headers=c["headers"], tokens=tokens)
            out = dict(rendered=count, preferred=prefers_markdown(c["accept"]))
            if res:
                out.update(body=res.body.decode(), headers={k:v for k,v in res.headers.items() if c["method"] == "HEAD" or k != "content-length"})
            return out
        g = AgentGateway(name="Buns & rolls", url=SITE, base_path="/api", guides=dict(agents=True, agentsMarkdown=True),
                         surfaces={k:False for k in c.get("off", [])})
        page = c.get("page")
        base = dict(absolute=c.get("absolute",False), links=page.get("links", {}) if page is not None else None)
        options = dict(**base, markdown_url=page.get("markdownUrl") if page else None)
        headers = agent_discovery_headers(g, **options, link=c.get("link"), vary=c.get("vary"))
        notice = c.get("notice", {})
        return dict(targets=discovery_links(g, **base), head=agent_head_tags(g, **options), headers=headers,
                    again=agent_discovery_headers(g, **options, **headers), parsed=parse_link_header(headers.get("link")),
                    notice=agent_notice(g, **base, heading=notice.get("heading","For AI agents"),
                                        class_name=notice.get("className","agentgate-notice"),site_name=notice.get("siteName")),
                    robots=agent_robots_txt(g), tag=catalog_link_tag(g))
    except (TypeError, ValueError):
        return {"invalid":True}

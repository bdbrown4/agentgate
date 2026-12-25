from agentgate_connect import AgentGateway, OAuthServer
from starlette.responses import PlainTextResponse
from fixture_approval import SITE, exchange


async def run(store, c):
    keys = [dict(key=name, scopes=scopes) for name, scopes in
            (("alice", ["quote", "stock"]), ("bob", ["quote"]), ("all", ["*"])) if c.get("removed") != name]
    actor = c.get("consent")

    def authorize(info):
        if actor == "deny":
            return False
        if actor == "login":
            return PlainTextResponse("Login requested", 403)
        if actor == "once":
            return ["quote"]
        return dict(subject="user & <A> 🥞", scopes=["quote"])

    def refresh(grant):
        return actor == "user" and grant["subject"] == "user & <A> 🥞"

    def metadata(url):
        if c.get("metadataOffline"):
            raise TimeoutError("fixture downtime")
        return dict(client_id=url, redirect_uris=["https://app.example/return"])

    auth = OAuthServer(store=store, on_authorize=authorize if actor else None, on_refresh=refresh if actor else None,
                       code_ttl_ms=c.get("codeMs", 300000), access_token_ttl_ms=c.get("accessMs", 3600000),
                       refresh_token_ttl_ms=c.get("refreshMs", 2592000000), refresh_family_ttl_ms=c.get("familyMs"),
                       allow_wildcard_scope=c.get("wildcard", False),
                       allow_client_metadata_documents=c.get("cimd", False), client_metadata_hosts=["app.example"],
                       fetch_metadata=metadata)
    g = AgentGateway(name="OAuth test", url=SITE, base_path="/api", state=store, required=True, keys=keys,
                     audience=c.get("resources", [SITE+"/api/mcp", SITE+"/api/a2a"]),
                     authorization_servers=["https://id.example"] if c.get("external") else (),
                     oauth=None if c.get("external") else auth)
    if "verify" in c:
        p = await auth.verify(c["verify"])
        return p and dict(id=p.id, name=p.name, scopes=p.scopes, anonymous=p.anonymous)
    return await exchange(g, c)

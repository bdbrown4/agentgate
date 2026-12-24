import asyncio
import re
from agentgate_connect import JwtAuthenticator, IntrospectionAuthenticator


async def run(c):
    opts = {re.sub(r"([A-Z])", lambda m: "_" + m.group().lower(), k): v for k, v in c.items()
            if k not in ("op", "tokens", "parallel", "endpoint", "issuer")}
    auth = (IntrospectionAuthenticator(endpoint=c["endpoint"], client_id="app", client_secret="secret", **opts)
            if "endpoint" in c else JwtAuthenticator(issuer=c["issuer"], **opts))

    async def check(token):
        p = await auth.verify(token)
        return p and dict(id=p.id, name=p.name, scopes=p.scopes, anonymous=p.anonymous)

    if c.get("parallel"):
        return await asyncio.gather(*(check(t) for t in c["tokens"]))
    return [await check(t) for t in c["tokens"]]

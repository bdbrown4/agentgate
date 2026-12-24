import asyncio
from copy import deepcopy

from agentgate_connect import UcpCommerce, UcpError, create_ucp_gateway, ucp_catalog_platform
from fixture_approval import SITE,exchange


async def run(c):
    if c.get("action")=="platform":return ucp_catalog_platform()
    events,saved=[],{}
    mode=c.get("mode")
    deferred=None

    def catalog(q):
        events.append(dict(step="catalog",request=q))
        return c["products"]

    def authorize(ctx):
        info=dict(step="authorize",operation=ctx.operation,platform=ctx.platform,transport=ctx.transport,
                  bytes=len(ctx.raw_body),body=deepcopy(ctx.body),method=ctx.method,url=ctx.url,signature=ctx.headers.get("signature"))
        if ctx.id is not None:info["id"]=ctx.id
        if ctx.idempotency_key is not None:info["key"]=ctx.idempotency_key
        events.append(info)
        if mode=="tamper":ctx.body["changed"]=True
        if mode=="raw":object.__setattr__(ctx,"raw_body",b"edited")
        return None if mode=="deny" else "alice"

    def merchant(ctx):
        info=dict(step=ctx.operation,principal=ctx.principal,body=ctx.body)
        if ctx.approved_checkout is not None:info["approved"]=ctx.approved_checkout
        events.append(info)
        if mode=="merchantError":raise RuntimeError("private details")
        if mode=="publicError":raise UcpError(409,"out_of_stock","Item unavailable")
        return c["outputs"][ctx.operation]

    def approve(ctx,current):
        events.append(dict(step="consent",id=current["id"],principal=ctx.principal))
        if mode=="mutateTerms":current["currency"]="JPY"
        if mode=="mutateInput":ctx.body["changed"]=True
        return mode!="noConsent"

    async def journal(key,write):
        nonlocal deferred
        events.append(dict(step="journal",key=dict(key)))
        if mode=="late":deferred=write
        if mode in ("late","replay"):return c["replay"]
        k=key["idempotencyKey"]
        if k in saved:
            f,v=saved[k]
            if f!=key["fingerprint"]:raise UcpError(409,"conflict","Replay conflict")
            return v
        result=(await asyncio.gather(write(),write()))[0] if mode=="double" else await write()
        saved[k]=key["fingerprint"],result
        return result

    lifecycle=dict.fromkeys(["create","get","update","cancel"],merchant)
    opts=dict(authorize=authorize,approve_completion=approve,execute_once=journal)
    if c.get("cart"):
        opts["cart"]={"handoff":dict(create=merchant),"partial":dict(create=merchant,get=merchant)}.get(c["cart"],lifecycle)
    if c.get("checkout"):opts["checkout"]=dict(lifecycle,complete=merchant)
    if c.get("order"):opts["order"]=dict(get=merchant)
    if omit:=c.get("omit"):
        opts[{"authorize":"authorize","executeOnce":"execute_once","approveCompletion":"approve_completion"}[omit]]=None
    config=UcpCommerce(**opts) if any(k in opts for k in ("cart","checkout","order")) or c.get("emptyCommerce") else None
    try:
        g=create_ucp_gateway(site=c.get("site",SITE),platforms=c["platforms"],catalog=catalog if c.get("catalog") else None,
             commerce=config,payment_handlers=c.get("handlers"),mcp_auth=dict(required=True,keys=[dict(key="fixture")]) if c.get("auth") else None)
    except ValueError:return {"invalid":True}
    if c.get("unpin"):
        for p in c["platforms"].values():p["ucp"]["version"]="changed"
    replies=[await exchange(g,r) for r in c["requests"]]
    if deferred:
        try:
            await deferred()
            events.append({"step":"unexpected"})
        except RuntimeError:events.append({"step":"closed"})
    return dict(events=events,replies=replies)

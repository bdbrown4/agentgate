from agentgate_connect import AgentGateway, GatewayPlugin, RegistryConflictError
from fixture_approval import SITE, exchange


async def run(c):
    events=[]
    g=AgentGateway(name="Plugins",url=SITE,keys=[dict(key="trusted",scopes=["read"])],on_event=events.append)
    key=(c["prefix"]+"__" if c["prefix"] else "")+"list"
    reg=g.provider()
    async def replies():
        return [await exchange(g,item) for item in c["requests"]]

    r=dict(before=await replies(),revisions=[reg.revision],duplicate=False,blocked=False)
    def add(owner,scoped=False,more=False,implicit=False):
        def setup(api):
            @api.tool("list",public=not scoped and not implicit,scopes=["read"] if scoped else [])
            async def handler(args,ctx):
                return {"content":[dict(type="text",text="new" if scoped else "old")]}
            if more:
                api.resource("shop://menu",name="Menu")(lambda:{"contents":[]})
                api.prompt("browse")(lambda _:{"messages":[]})
                api.skill(dict(id="suggest",name="Suggest",description="Suggest an item."))
        g.use(GatewayPlugin(owner,setup,c["prefix"]))
    add("catalog",more=True)
    try: add("conflict")
    except RegistryConflictError as e:
        r["duplicate"]=e.existing_owner=="catalog" and e.new_owner=="conflict"
    r["open"]=await replies()
    r["owners"]=[]
    for kind,field in zip(("tools","resources","prompts","skills"),("name","uri","name","id")):
        view=g.provider(kind)
        r["owners"].append(view.owner_of(view.list()[0][field]))
    r["revisions"].append(reg.revision)
    r["removed"]=g.unregister("tools",key)
    r["missing"]=g.unregister("tools",key)
    try: add("unclassified",implicit=True)
    except ValueError: r["blocked"]=True
    r["deleted"]=await replies()
    r["revisions"].append(reg.revision)
    add("private",scoped=True)
    reg.get(key)["scopes"].clear()
    r["scoped"]=await replies()
    r["revisions"].append(reg.revision)
    return dict(r,events=events)

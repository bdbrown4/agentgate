"""Use real native APIs to project the same public business. Never inspect a live catalog."""
import json
import sys

from consumer import COMMANDS, sessions

shop = dict(name="A & B", type="Bakery", url="https://menu.example/shop/", currency="USD", city="Mentor",
            description="With a <crisp> crust", logo="../brand/logo.svg", apiKey="do-not-log-this")
slot = dict(method="Counter", date="2027-01-22", time="13:00–14:00", timeZone="America/New_York",
            publicLocation="Mentor", privateAddress="do-not-log-this")
loaf = dict(name="Brown bread", url="bread/full", sku="bb1", inventory=987654, hideInventoryLevel=True, price="10.00",
            description="Malt & rye. </script><tag>", image="./loaf.jpg", properties=[dict(name="Slices", value="12")],
            pickups=[slot], wholesale="do-not-log-this")


def scenarios():
    def product(item, b=shop):
        return dict(action="product", business=b, item=item)

    yield product(loaf)
    yield product(dict(loaf,pickups=[]))
    yield product({k:v for k,v in loaf.items() if k != "pickups"})
    yield product(dict(loaf,inventory=0, hideInventoryLevel=False))
    yield product(dict(loaf,price="0.25",url="/bread?x=1&y=2",inventory=1,hideInventoryLevel=False))
    yield product(dict(loaf,inventory=0),dict(name="Local", url="https://example.org", currency="EUR"))
    yield dict(action="menu", business=shop)
    yield dict(action="menu", business=shop, items=[])
    yield dict(action="menu",business=shop,menuName="Bread",items=[loaf,dict(loaf,name="Rolls", inventory=0, pickups=[])])
    for diff in [dict(price="-8"),dict(price="1e3"),dict(inventory=-1),dict(inventory=3.5),dict(inventory=2**53),
                 dict(sku=" "),dict(name=""),dict(url="javascript:example"),dict(image="data:,text"),
                 dict(image="https://user:pass@cdn.example/loaf"), dict(description=" "), dict(pickups=[dict(slot,date="")])]:
        yield product(dict(loaf, **diff))
    for change in [dict(currency="usd"),dict(currency="EU"),dict(url="file:///bakery"),dict(id="data:,text")]:
        yield product(loaf, dict(shop,**change))
    for diff in [{},dict(enabled=False),dict(reservedNames=["cart","add_bread"]),dict(reservedNames=["other"]),
                 dict(description=" "),dict(name=" "),dict(name="a"*128),dict(name="b"*129),dict(name="mcp:add")]:
        yield dict(action="form",form=dict({"name":"add_bread","description":"Wait for review"},**diff),
                   fields=[dict(name="quantity",description="How many?",title="Quantity"),
                           dict(name="sliced",description="Slice this loaf."),dict(name="",description="hidden"),
                           dict(name="size",description=" ",title="Size"),dict(name="flavor",description="Option",title=" ")])
    for signals in [{}, {"search":"yes"}, {"extra":"no","ai-input":"yes","search":"no","ai-train":"yes"}, {"search":"maybe"}]:
        yield dict(action="signals",signals=signals)
        yield dict(action="signals",signals=signals,headers={"Content-Signal":"","other":"keep"})
    for mode in [None,"full","compact","other"]:
        yield dict(action="format",value={"price":8,"memo":"Sample","__proto__":1,"a":None},fields=["price","__proto__","a","missing"],
                   **({"mode":mode} if mode else {}))


if __name__ == "__main__":
    targets = list(dict.fromkeys(["typescript", *(sys.argv[1:] or COMMANDS)]))
    with sessions(targets) as peers:
        for client in peers:
            client("open", store="memory", namespace="markup")
        for i, example in enumerate(scenarios()):
            expected = peers[0]("markup", **example)
            serial = json.dumps(expected,sort_keys=True)
            assert "do-not-log-this" not in serial and "987654" not in serial and "toolautosubmit" not in serial
            if i < 9:
                assert expected["safe"] and expected["result"]["@context"] == "https://schema.org"
            if 9 <= i < 25:
                assert expected == {"invalid":True}, i
            for client in peers[1:]:
                result = client("markup", **example)
                assert result == expected, (client.name,i,example["action"],result,expected)
        print("PASS", i+1, "catalog, form, content-signal and response cases across", *targets)

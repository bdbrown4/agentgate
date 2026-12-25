using AgentGate.Connect;
using System.Text.Json.Nodes;
using System.Text.Json;

sealed partial class Consumer
{
    private static object Markup(JsonObject c)
    {
        T Read<T>(string key) => c[key].Deserialize<T>(JsonSerializerOptions.Web)!;
        try
        {
            switch ((string)c["action"]!)
            {
                case "product": case "menu":
                    var b = Read<CatalogBusiness>("business");
                    var node = (string?)c["action"]=="product" ? CatalogMarkup.ProductJsonLd(b,Read<CatalogProduct>("item")) :
                        CatalogMarkup.MenuJsonLd(b,Read<CatalogProduct[]?>("items"),(string?)c["menuName"]??"Menu");
                    var raw = CatalogMarkup.SerializeJsonLd(node);
                    return new {result=JsonNode.Parse(raw),safe=!raw.Contains('<')};
                case "form":
                    var f = c["form"]!;
                    var form = new WebMcpForm((string)f["name"]!,(string)f["description"]!, (bool?)f["enabled"]??true,
                        f["reservedNames"]?.Deserialize<string[]>());
                    return new {form=form.Form,fields=c["fields"]!.AsArray().Select(v=>form.Field(
                        (string)v!["name"]!, (string)v["description"]!, (string?)v["title"]))};
                case "signals":
                    return ContentSignals.Headers(Read<Dictionary<string,string>>("signals"),Read<Dictionary<string,string>?>("headers"))
                        .ToDictionary(p=>p.Key.ToLowerInvariant(),p=>p.Value);
                case "format":
                    var calls=0;
                    var value=Efficiency.SelectResponse(c["value"]!.AsObject(),(string?)c["mode"],record=>{
                        calls++; return Efficiency.PickFields(record,Read<string[]>("fields"));
                    });
                    return new {calls,value};
            }
        }
        catch (Exception e) when (e is ArgumentException or JsonException or FormatException)
        { return new {invalid=true}; }
        throw new InvalidOperationException("unknown markup operation");
    }
}

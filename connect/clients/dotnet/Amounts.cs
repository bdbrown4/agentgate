using AgentGate.Connect;
using System.Text.Json;
using System.Text.Json.Nodes;
using AgentGate.Connect.Payments;
sealed partial class Consumer
{

    private static object Amount(JsonNode? v)
    {
        try
        {
            if(v!["terms"] is JsonObject t)return PaymentRules.TermsFingerprint(t);
            if(v["scopes"] is JsonArray a)return PaymentRules.ActionsFromScopes(a.Select(x=>(string)x!)).Order(StringComparer.Ordinal).ToArray();
            var m=v["format"]!=null?Money.Parse((string)v["text"]!,MoneyFormat.Read(v["format"])):Money.Read(v["amount"],(bool?)v["zero"]??false,(long?)v["cap"]);
            if(v["add"]!=null)m+=Money.Read(v["add"],true);
            return new{value=m.ToJson(),display=m.ToString(),terms=m.ToTerms()};
        }
        catch(Exception e) when(e is ArgumentException or InvalidOperationException or FormatException or OverflowException){return new{invalid=true};}
    }
    private async Task<object> Amounts(JsonObject c)
    {
        if(c["values"] is JsonArray a)return a.Select(Amount).ToArray();
        var validate = (string?)c["action"] == "validateLimits";
        SpendBudget b;
        try
        {
            var limits = c["limits"].Deserialize<SpendLimit[]>() ?? throw new JsonException();
            b = new SpendBudget(store, limits, allowUnconfiguredCurrencies:(bool?)c["allowOther"]??false);
        }
        catch (Exception e) when (validate && e is JsonException or ArgumentException) { return "invalid"; }
        if (validate) return "valid";
        try
        {
            switch((string?)c["action"])
            {
                case "reserve":
                    var h=c["hold"]!;
                    return await b.ReserveAsync((string)h["id"]!,(string)h["principalId"]!,(string)h["operationId"]!,Money.Read(h["amount"]));
                case "total":
                    var code=(string)c["currency"]!;
                    var r=new JsonObject{["total"]=await b.WindowTotalAsync(code)};
                    if(await b.RemainingAsync(code) is Money m)r["remaining"]=m.ToJson();
                    return r;
                case "release":return await b.ReleaseAsync((string)c["id"]!);
                default:return await b.SettleAsync((string)c["id"]!);
            }
        }
        catch(BudgetExceededException){return "limited";}
        catch(InvalidOperationException){return "transition";}
    }
}

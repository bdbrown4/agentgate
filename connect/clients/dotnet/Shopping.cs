using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private static async Task<object> Shopping(JsonObject c)
    {
        if((string?)c["action"]=="platform")return UcpGateway.CatalogPlatform();
        List<object> events=[];
        var mode=(string?)c["mode"];
        var omit=(string?)c["omit"];
        Func<Task<JsonObject>>? deferred=null;
        var saved=new Dictionary<string,(string?,JsonObject)>();
        ValueTask<JsonArray> Catalog(string? query,CancellationToken token){
            var req=new JsonObject();if(query!=null)req["query"]=query;
            events.Add(new{step="catalog",request=req});
            return ValueTask.FromResult(c["products"]!.AsArray());
        }
        ValueTask<string?> Authorize(UcpRequest q,CancellationToken token){
            var item=new JsonObject{["step"]="authorize",["operation"]=q.Operation,["platform"]=q.Platform,["transport"]=q.Transport,
                ["method"]=q.Method,["url"]=q.Url,["signature"]=q.Headers.GetValueOrDefault("Signature"),
                ["bytes"]=q.RawBody.Length,["body"]=q.Body.DeepClone()};
            if(q.Id!=null)item["id"]=q.Id;if(q.IdempotencyKey!=null)item["key"]=q.IdempotencyKey;
            events.Add(item);
            if(mode=="tamper")q.Body["changed"]=true;
            if(mode=="raw")q.RawBody[0]^=1;
            return ValueTask.FromResult(mode=="deny"?null:"alice");
        }
        ValueTask<JsonObject> Merchant(UcpRequest q,CancellationToken token){
            var item=new JsonObject{["step"]=q.Operation,["body"]=q.Body.DeepClone(),["principal"]=q.Principal};
            if(q.ApprovedCheckout!=null)item["approved"]=q.ApprovedCheckout.DeepClone();
            events.Add(item);
            if(mode=="publicError")throw new UcpError(409,"out_of_stock","Item unavailable");
            if(mode=="merchantError")throw new InvalidDataException("private details");
            return ValueTask.FromResult(c["outputs"]![q.Operation]!.AsObject());
        }
        ValueTask<bool> Consent(UcpRequest q,JsonObject current,CancellationToken token){
            events.Add(new{step="consent",id=(string?)current["id"],principal=q.Principal});
            if(mode=="mutateInput")q.Body["changed"]=true;
            if(mode=="mutateTerms")current["currency"]="JPY";
            return ValueTask.FromResult(mode!="noConsent");
        }
        async ValueTask<JsonObject> Journal(JsonObject key,Func<Task<JsonObject>> run,CancellationToken token){
            events.Add(new{step="journal",key});
            if(mode=="late")deferred=run;
            if(mode is "late" or "replay")return c["replay"]!.AsObject();
            var k=(string)key["idempotencyKey"]!;
            if(saved.TryGetValue(k,out var prev)){
                if(prev.Item1!=(string?)key["fingerprint"])throw new UcpError(409,"conflict","Replay conflict");
                return prev.Item2;
            }
            var value=mode=="double"?(await Task.WhenAll(run(),run()))[0]:await run();
            saved[k]=((string?)key["fingerprint"],value);
            return value;
        }
        var full=new UcpResource(Merchant,Merchant,Merchant,Merchant,Merchant);
        UcpResource? cart=(string?)c["cart"] switch{"full"=>full,"handoff"=>new(Merchant),"partial"=>new(Merchant,Merchant),_=>null};
        UcpResource? checkout=(bool?)c["checkout"]==true?full:null;
        UcpResource? order=(bool?)c["order"]==true?new(Get:Merchant):null;
        UcpCommerce? config=cart!=null||checkout!=null||order!=null||(bool?)c["emptyCommerce"]==true
            ?new(omit=="authorize"?null!:Authorize,omit=="executeOnce"?null:Journal,omit=="approveCompletion"?null:Consent,cart,checkout,order):null;
        UcpGateway app;
        try{
            app=new UcpGateway((string?)c["site"]??Site,c["platforms"]!.AsObject(),(bool?)c["catalog"]==true?Catalog:null,
                     config,c["handlers"] as JsonObject,(bool?)c["auth"]==true?new UcpAuth([new("fixture")],true):null);
        }catch(ArgumentException){return new{invalid=true};}
        if((bool?)c["unpin"]==true)foreach(var (_,d) in c["platforms"]!.AsObject())d!["ucp"]!["version"]="changed";
        List<object> replies=[];
        foreach(var req in c["requests"]!.AsArray())replies.Add(await Exchange(app.HandleAsync,req!.AsObject()));
        if(deferred!=null)try{await deferred();events.Add(new{step="unexpected"});}catch(InvalidOperationException){events.Add(new{step="closed"});}
        return new{events,replies};
    }
}

using Microsoft.AspNetCore.Http;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

/// <summary>The only checkout item fields supplied by a buyer.</summary>
public sealed record AcpItem(string Id,int Quantity);
/// <summary>A merchant price in minor units.</summary>
public sealed record AcpPricedItem(string Id,int Quantity,long UnitAmount,string? Name=null);
/// <summary>Merchant-computed charges for the current cart. Discount is a positive deduction.</summary>
public sealed record AcpTotals(string Currency,long Subtotal,long Total,long Tax=0,long Shipping=0,long Discount=0);
/// <summary>Transient input to ValidateTokenAsync and RedeemTokenAsync. Never log the token.</summary>
public sealed record AcpTokenInput(string HandlerId,string Token,string PrincipalId,Money Amount,JsonObject Session)
{
    /// <inheritdoc/>
    public override string ToString()=>"ACP token [redacted]";
}
/// <summary>Merchant-owned prices and settlement. Implement callbacks on trusted infrastructure only.</summary>
public abstract class AcpMerchantHost(string name,string currency)
{
    /// <summary>Merchant label used for terms and receipts.</summary>
    public string Name {get;}=name;
    /// <summary>One currency with two decimal places.</summary>
    public string Currency {get;}=currency;
    /// <summary>Look up authoritative catalog prices. Do not trust amounts from the caller.</summary>
    public abstract ValueTask<AcpPricedItem[]> LineItemsAsync(AcpItem[] items,CancellationToken token);
    /// <summary>Compute totals including any tax, discounts and shipping.</summary>
    public abstract ValueTask<AcpTotals> TotalsAsync(AcpPricedItem[] items,CancellationToken token);
    /// <summary>Public payment handler descriptions.</summary>
    public abstract JsonArray Handlers();
    /// <summary>Public fulfillment options.</summary>
    public virtual JsonArray FulfillmentOptions()=>[];
    /// <summary>Verify a token before dispatch without consuming it. Refuse by throwing.</summary>
    public virtual ValueTask ValidateTokenAsync(AcpTokenInput input,CancellationToken token)=>ValueTask.CompletedTask;
    /// <summary>Redeem once per session. Return an opaque reference and safely replay after an outage.</summary>
    public abstract ValueTask<string> RedeemTokenAsync(AcpTokenInput input,CancellationToken token);
    /// <summary>Produce a signed statement covering this revision. Required when AP2 is enabled.</summary>
    public virtual ValueTask<string?> SignCheckoutAsync(JsonObject terms,CancellationToken token)=>ValueTask.FromResult<string?>(null);
    /// <summary>Safely recover an existing order by operation ID when a retry follows an outage.</summary>
    public abstract ValueTask<JsonObject> CreateOrderAsync(JsonObject session,string reference,string operationId,CancellationToken token);
    /// <summary>Look up a merchant-side order.</summary>
    public virtual ValueTask<JsonObject?> GetOrderAsync(string id,CancellationToken token=default)=>ValueTask.FromResult<JsonObject?>(null);
}

/// <summary>Experimental ACP checkout backed by the merchant's payment engine, state store and checkout signer.</summary>
public sealed partial class AcpSurface(PaymentsEngine engine,AcpMerchantHost merchant,IStateStore store)
{
    /// <summary>Session wire version.</summary>
    public const string Snapshot="2026-04-17";
    /// <summary>Accepted API-Version values.</summary>
    public static IReadOnlyList<string> SupportedVersions=>[Snapshot,"2026-01-16"];
    /// <summary>Session time source for tests and deployments.</summary>
    public TimeProvider Clock{get;init;}=TimeProvider.System;
    /// <summary>How long a checkout may remain open.</summary>
    public TimeSpan SessionTtl{get;init;}=TimeSpan.FromDays(1);
    /// <summary>Replay protection window.</summary>
    public TimeSpan IdempotencyTtl{get;init;}=TimeSpan.FromDays(1);
    /// <summary>Require an AP2 verifier at mount time.</summary>
    public bool RequireAp2{get;init;}
    /// <summary>Map an offered handler to an installed payment method.</summary>
    public Func<JsonObject,string?>? Method{get;init;}
    private MoneyFormat Format=>new(merchant.Currency,2);
    private DateTimeOffset Now=>Clock.GetUtcNow();
    private static string? Text(JsonNode? n)=>n is JsonValue v&&v.TryGetValue<string>(out var str)?str:null;
    private static JsonObject Copy(JsonNode? n)=>n!.DeepClone().AsObject();
    private static JsonObject View(JsonObject rec)
    {
        var v=Copy(rec["session"]);
        if(rec["order"] is JsonObject o)v["order"]=o.DeepClone();
        if(Text(rec["checkoutJwt"]) is string jwt)v["ap2_checkout_jwt"]=jwt;
        return v;
    }
    private sealed record Reply(int Status,JsonObject Body,bool Cache=false,JsonObject? Headers=null);
    private static Reply Error(int status,string code,string message,string? param=null)
    {
        JsonObject b=new(){["type"]=status>=500?"processing_error":"invalid_request",["code"]=code,["message"]=message};
        if(param is not null)b["param"]=param;
        return new(status,b);
    }
    private static Reply Ok(JsonObject rec)=>new(200,View(rec),true);
    private static Reply Busy()=>Error(409,"idempotency_in_flight","A request with this Idempotency-Key is currently being processed")
        with{Headers=new JsonObject{["Retry-After"]="1"}};
    /// <summary>Read internal checkout state, including its owner. Never expose the raw record.</summary>
    public async ValueTask<JsonObject?> LoadAsync(string id,CancellationToken token=default)=>
        await store.GetAsync("acp:session:"+id,token) as JsonObject;
    /// <summary>Store an internal checkout. Use the HTTP routes for authenticated changes.</summary>
    public ValueTask SaveAsync(JsonObject rec,CancellationToken token=default)=>
        store.SetAsync("acp:session:"+Text(rec["session"]!["id"]),rec,SessionTtl,token);
    private static long Total(JsonObject s)=>(long)s["totals"]!.AsArray().First(l=>Text(l!["type"])=="total")!["amount"]!;
    internal static JsonObject Line(string kind,string text,long amount)=>new(){["type"]=kind,["display_text"]=text,["amount"]=amount};
    private static AcpItem Item(JsonNode? v)
    {
        if(v is not JsonObject o||Text(o["id"]) is not {Length:>0} id||o["quantity"] is not JsonValue q||
           q.GetValueKind()!=JsonValueKind.Number||!decimal.TryParse(q.ToJsonString(),NumberStyles.Float,CultureInfo.InvariantCulture,out var n)||
           n is <1 or >1000||n!=decimal.Truncate(n))throw new ArgumentException("Invalid line item");
        return new AcpItem(id,(int)n);
    }
    private async Task<(JsonArray Lines,JsonArray Totals,JsonArray Terms,long Total)> Price(JsonArray items,CancellationToken token)
    {
        if(items.Count==0)throw new ArgumentException("Empty basket");
        var requested=items.Select(Item).ToArray();
        var lines=await merchant.LineItemsAsync([..requested],token);
        static IEnumerable<AcpItem> Sorted(IEnumerable<AcpItem> src)=>src.OrderBy(i=>i.Id,StringComparer.Ordinal).ThenBy(i=>i.Quantity);
        if(!Sorted(requested).SequenceEqual(Sorted(lines.Select(l=>new AcpItem(l.Id,l.Quantity)))))throw new ArgumentException("Different basket");
        long subtotal=0;
        JsonArray priced=[],terms=[];
        foreach(var l in lines)
        {
            var amount=checked(l.Quantity*new Money(l.UnitAmount,Format).Minor);
            subtotal=checked(subtotal+amount);
            var v=new JsonObject{["id"]=l.Id,["item"]=new JsonObject{["id"]=l.Id},["quantity"]=l.Quantity,["unit_amount"]=l.UnitAmount,
               ["totals"]=new JsonArray(Line("items_base_amount","Item(s) total",amount),Line("total","Total",amount))};
            if(l.Name is not null)v["name"]=l.Name;
            priced.Add(v);
            terms.Add(new JsonObject{["id"]=l.Id,["quantity"]=l.Quantity,["unit_amount"]=l.UnitAmount,["subtotal"]=amount});
        }
        var t=await merchant.TotalsAsync(lines,token);
        foreach(long n in new[]{subtotal,t.Total,t.Shipping,t.Discount,t.Tax})_ = new Money(n,Format);
        if(t.Currency!=merchant.Currency||t.Subtotal!=subtotal||t.Total<=0||t.Total!=subtotal+t.Shipping+t.Tax-t.Discount)
            throw new ArgumentException("Inconsistent totals");
        JsonArray amounts=[Line("items_base_amount","Item(s) total",subtotal)];
        if(t.Discount>0)amounts.Add(Line("discount","Discount",-t.Discount));
        amounts.Add(Line("subtotal","Subtotal",subtotal-t.Discount));
        if(t.Shipping>0)amounts.Add(Line("fulfillment","Fulfillment",t.Shipping));
        if(t.Tax>0)amounts.Add(Line("tax","Tax",t.Tax));
        amounts.Add(Line("total","Total",t.Total));
        return(priced,amounts,terms,t.Total);
    }
    private async Task<Reply> Quote(JsonObject rec,JsonObject body,bool create,CancellationToken token)
    {
        var session=rec["session"]!.AsObject();
        try
        {
            var raw=body["line_items"]??session["line_items"];
            var p=await Price(raw!.AsArray(),token);
            if(!create)
            {
                if(!JsonNode.DeepEquals(session["line_items"],p.Lines)||Total(session)!=p.Total)
                {
                    rec["revision"]=(int)rec["revision"]!+1;
                    rec.Remove("order");
                    session["links"]=new JsonArray();
                    session["messages"]=new JsonArray(new JsonObject{["type"]="warning",["code"]="price_change",["content_type"]="plain",
                        ["content"]="The total changed: a previous approval or payment attempt no longer applies to these terms."});
                }
                if(body["selected_fulfillment_options"] is JsonArray opts)session["selected_fulfillment_options"]=opts.DeepClone();
                session["updated_at"]=SpendBudget.Stamp(Now);
            }
            session["line_items"]=p.Lines;
            session["totals"]=p.Totals;
            foreach(string k in new[]{"buyer","fulfillment_details"})
                if(body.ContainsKey(k)&&(!create||body[k] is not null))session[k]=body[k]?.DeepClone();
            session["status"]=merchant.Handlers().Count>0?"ready_for_payment":"not_ready_for_payment";
            var jwt=await merchant.SignCheckoutAsync(new JsonObject{["id"]=Text(session["id"]),["merchant"]=merchant.Name,
                ["currency"]=merchant.Currency,["line_items"]=p.Terms,["revision"]=(int)rec["revision"]!,["total"]=p.Total},token);
            rec.Remove("checkoutJwt");
            if(!string.IsNullOrEmpty(jwt))rec["checkoutJwt"]=jwt;
        }
        catch(Exception ex)when(ex is not OperationCanceledException)
        {
            return Error(400,"invalid_checkout","The merchant could not price or sign the requested checkout");
        }
        await SaveAsync(rec,token);
        return Ok(rec);
    }
    private async Task<Reply> Create(string owner,JsonObject body,string idem,string? requestId,CancellationToken token)
    {
        if(body["line_items"] is not JsonArray)return Error(400,"missing_line_items","line_items is required","$.line_items");
        var now=Now;
        var s=new JsonObject{
            ["id"]="cs_"+Guid.NewGuid().ToString(),["protocol"]=new JsonObject{["version"]=Snapshot},["currency"]=merchant.Currency,
            ["fulfillment_options"]=merchant.FulfillmentOptions().DeepClone(),["messages"]=new JsonArray(),["links"]=new JsonArray(),
            ["capabilities"]=new JsonObject{["payment"]=new JsonObject{["handlers"]=merchant.Handlers().DeepClone()}},
            ["created_at"]=SpendBudget.Stamp(now),["updated_at"]=SpendBudget.Stamp(now),["expires_at"]=SpendBudget.Stamp(now+SessionTtl)};
        if(body["metadata"] is not null)s["metadata"]=body["metadata"]!.DeepClone();
        var rec=new JsonObject{["session"]=s,["revision"]=1,["principalId"]=owner,["createdAt"]=now.ToUnixTimeMilliseconds()};
        var result=await Quote(rec,body,true,token);
        if(result.Status!=200)return result;
        JsonObject headers=new(){["Idempotency-Key"]=idem};
        if(!string.IsNullOrEmpty(requestId))headers["Request-Id"]=requestId;
        return result with{Status=201,Headers=headers};
    }

    private async Task<Reply> Complete(AgentGateway g,Principal who,JsonObject rec,JsonObject body,CancellationToken token)
    {
        var s=rec["session"]!.AsObject();
        if(Text(s["status"])=="completed")return Ok(rec);
        if(Text(s["status"])=="canceled")return Error(409,"session_canceled","The checkout was canceled");
        if(body["payment_data"] is not JsonObject pd||Text(pd["handler_id"]) is not {Length:>0} handlerId||
            Text(pd["token"]) is not {Length:>0} credential)
            return Error(400,"missing_payment_data","payment_data with handler_id and token is required","$.payment_data");
        var handler=merchant.Handlers().OfType<JsonObject>().FirstOrDefault(h=>Text(h["id"])==handlerId);
        if(handler is null)return Error(400,"unsupported_handler","Unknown payment handler");
        JsonObject? mandates=null;
        if(body["mandates"] is JsonObject raw&&Text(raw["checkout"]) is string checkout&&Text(raw["payment"]) is string payment)
        {
            if(Text(rec["checkoutJwt"]) is not string jwt)return Error(500,"checkout_not_signed","The merchant has no signed checkout");
            if(raw.ContainsKey("checkout_jwt")&&Text(raw["checkout_jwt"])!=jwt)
                return Error(400,"checkout_mismatch","The mandates are bound to a different checkout");
            mandates=new JsonObject{["checkout"]=checkout,["payment"]=payment,["checkoutJwt"]=jwt};
            if(raw["open_checkout"] is JsonArray oc)mandates["openCheckout"]=oc.DeepClone();
            if(raw["open_payment"] is JsonArray op)mandates["openPayment"]=op.DeepClone();
        }
        else if(engine.Ap2 is not null||RequireAp2)
            return Error(400,"ap2_mandate_required","This merchant requires AP2 Checkout and Payment Mandates","$.mandates");
        Money total=new(Total(s),Format);
        AcpTokenInput TokenInput()=>new(handlerId,credential,who.Id,total,Copy(s));
        if(rec["redemption"] is null)
        {
            try{await merchant.ValidateTokenAsync(TokenInput(),token);}
            catch(Exception ex)when(ex is not OperationCanceledException)
            {return Error(400,"invalid_payment_token","The payment token is invalid for this checkout");}
        }
        var recovering=Text(s["status"])=="complete_in_progress";
        s["status"]="complete_in_progress";s["updated_at"]=SpendBudget.Stamp(Now);
        await SaveAsync(rec,token);
        async Task Mark(string status,string code,string text)
        {
            var line=new JsonObject{["type"]="error",["code"]=code,["content_type"]="plain",["content"]=text};
            if(code=="approval_required")line["resolution"]="requires_buyer_review";
            s["messages"]=new JsonArray(line);
            s["status"]=recovering&&code is ("approval_required" or "payment_declined")?"complete_in_progress":status;
            s["updated_at"]=SpendBudget.Stamp(Now);
            await SaveAsync(rec,token);
        }
        JsonObject outcome;
        try
        {
            var items=new JsonArray();
            foreach(var l in s["line_items"]!.AsArray().OfType<JsonObject>())
                items.Add(new JsonObject{["id"]=Text(l["id"]),["quantity"]=(int)l["quantity"]!,["unit"]=new Money((long)l["unit_amount"]!,Format).ToJson()});
            var input=new JsonObject{
                ["action"]="checkout:complete",["merchant"]=merchant.Name,["items"]=items,["total"]=total.ToJson(),
                ["idempotencyKey"]=$"acp:{s["id"]}:r{rec["revision"]}",["tool"]="acp__checkout_complete",
                ["description"]=$"ACP checkout {s["id"]} revision {rec["revision"]}"};
            if(mandates is not null)input["mandates"]=mandates;
            if((Method is null?handlerId:Method(handler)) is string method)input["method"]=method;
            outcome=await engine.PayAsync(who,input,token);
        }
        catch(Exception ex)when(ex is not OperationCanceledException)
        {return Error(502,"payment_engine_error","The payment could not be processed");}
        var note=Text(outcome["note"])??"Payment unavailable";
        switch(Text(outcome["result"]))
        {
            case "needs-approval":
                string url=Text(outcome["approvalUrl"])!;
                s["links"]=new JsonArray(new JsonObject{["type"]="approval",["url"]=url});
                await Mark("pending_approval","approval_required",$"A human must approve this payment at {url} - then retry complete with the same Idempotency-Key.");
                return new(202,View(rec),Headers:new JsonObject{["Location"]=url});
            case "needs-reconcile":
                var op=Text(outcome["operationId"]);
                await Mark("complete_in_progress","intervention_required",$"The payment outcome is unknown (operation {op}). It will be reconciled before any new payment; do not pay again.");
                var view=View(rec);view["operation_id"]=op;
                return new(409,view);
            case "declined":
                await Mark("ready_for_payment","payment_declined",note);
                return note.StartsWith("AP2:",StringComparison.Ordinal)?Error(400,"ap2_mandate_rejected",note):Error(402,"payment_declined",note);
            case "failed":
                await Mark("ready_for_payment","invalid",note);
                return Error(502,"payment_failed",note);
            case "paid":case "already-paid":break;
            default:return Error(502,"payment_engine_error","The payment outcome is not known");
        }
        string operation=(string)outcome["receipt"]!["operationId"]!;
        if(rec["redemption"] is null)
        {
            try
            {
                var reference=await merchant.RedeemTokenAsync(TokenInput(),token);
                ArgumentException.ThrowIfNullOrEmpty(reference);
                rec["redemption"]=new JsonObject{["reference"]=reference};
            }
            catch(Exception ex)when(ex is not OperationCanceledException)
            {
                await Mark("complete_in_progress","intervention_required",$"Payment succeeded ({operation}) but the payment token could not be redeemed. Retry complete to recover.");
                return Error(500,"redemption_failed","The payment token could not be redeemed");
            }
            await SaveAsync(rec,token);
        }
        if(rec["order"] is null)
        {
            try
            {
                var order=await merchant.CreateOrderAsync(Copy(s),Text(rec["redemption"]!["reference"])!,operation,token);
                ArgumentException.ThrowIfNullOrEmpty(Text(order["id"]));
                rec["order"]=order.DeepClone();
            }
            catch(Exception ex)when(ex is not OperationCanceledException)
            {
                await Mark("complete_in_progress","intervention_required",$"Payment succeeded ({operation}) but the order could not be created. Recover with the same Idempotency-Key.");
                return Error(500,"order_failed","The order could not be created");
            }
        }
        s["status"]="completed";s["messages"]=new JsonArray();s["links"]=new JsonArray();s["updated_at"]=SpendBudget.Stamp(Now);
        await SaveAsync(rec,token);
        g.Emit(new JsonObject{["type"]="tool_call",["tool"]="acp__checkout_complete",["agent"]=who.Name,["ok"]=true});
        return Ok(rec);
    }
    private async Task<Reply> Change(AgentGateway g,Principal who,string action,JsonObject rec,JsonObject body,CancellationToken token)
    {
        var s=rec["session"]!.AsObject();
        bool closed=Text(s["status"]) is "completed" or "canceled";
        if(!closed&&Now>DateTimeOffset.Parse(Text(s["expires_at"])!,CultureInfo.InvariantCulture))
        {
            s["status"]="expired";await SaveAsync(rec,token);
            return Error(409,"session_expired",$"Checkout session '{s["id"]}' expired") with{Cache=true};
        }
        if(action=="complete")return await Complete(g,who,rec,body,token);
        if(Text(s["status"])=="complete_in_progress")return Error(409,"payment_in_progress","A payment is in progress or awaiting reconciliation");
        if(action=="cancel")
        {
            if(Text(s["status"])=="completed")return Error(409,"session_completed","The checkout already completed; a refund is a separate operation");
            if(!closed)
            {
                s["status"]="canceled";s["updated_at"]=SpendBudget.Stamp(Now);
                await SaveAsync(rec,token);
            }
            return Ok(rec);
        }
        return closed?Error(409,"session_closed","The checkout is closed"):await Quote(rec,body,false,token);
    }

    private async Task<Reply> Dispatch(AgentGateway g,HttpContext ctx,Principal who,string prefix)
    {
        var token=ctx.RequestAborted;
        var req=ctx.Request;
        string version=req.Headers["API-Version"].ToString();
        if(version.Length==0)return Error(400,"api_version_required","API-Version header is required");
        if(!SupportedVersions.Contains(version))return Error(400,"unsupported_api_version","Unsupported API-Version");
        string path=req.Path.Value!;
        if(path.Contains("%2f",StringComparison.OrdinalIgnoreCase)||path.Contains('\uFFFD'))
            return Error(400,"invalid_session_id","Malformed session id");
        var tail=path[g.Path(prefix).Length..].TrimStart('/').Split('/');
        var id=tail[0];
        string action;
        if(req.Method=="GET")
        {
            if(id.Length==0||tail.Length>1)return Error(400,"invalid_session_id","A single checkout session id is required");
            action="get";
        }
        else if(tail.Length==1)action=id.Length==0?"create":"update";
        else if(tail.Length==2&&tail[1] is ("cancel" or "complete"))action=tail[1];
        else return Error(404,"unknown_endpoint","Unknown checkout session endpoint");
        string idem=req.Headers["Idempotency-Key"].ToString().Trim();
        var body=new JsonObject();
        if(action!="get")
        {
            if(idem.Length==0)return Error(400,"idempotency_key_required","Idempotency-Key header is required");
            if(idem.Length>255)return Error(400,"idempotency_key_invalid","Idempotency-Key is longer than 255 characters");
            try
            {
                body=await JsonNode.ParseAsync(req.Body,documentOptions:new(){AllowDuplicateProperties=false},cancellationToken:token) as JsonObject
                    ??throw new JsonException();
            }
            catch(JsonException){return Error(400,"invalid_json","Expected a JSON body");}
        }
        if(!who.Scopes.Contains("payments:pay")&&(action=="complete"||!who.Scopes.Contains("payments:read")))
            return Error(403,"insufficient_scope","This payment scope is required");
        async ValueTask<JsonObject?> Owned()
        {
            var row=await LoadAsync(id,token);
            return Text(row?["principalId"])==who.Id?row:null;
        }
        var missing=Error(404,"checkout_session_not_found",$"No checkout session '{id}'");
        if(action=="get")return await Owned() is JsonObject own?Ok(own):missing;
        string key="acp:v2:idem:"+Arguments.HashArguments(new JsonArray(who.Id,action,id))+":"+PaymentsEngine.Encode(idem);
        string digest=Arguments.HashArguments(body);
        Reply Replay(JsonNode? prior)
        {
            if(prior is not JsonObject r||(bool?)r["processing"]==true)return Busy();
            if(Text(r["requestHash"])!=digest)return Error(422,"idempotency_conflict","Idempotency-Key has already been used with a different request body");
            var h=Copy(r["headers"]);h["Idempotent-Replayed"]="true";
            return new((int)r["status"]!,Copy(r["body"]),Headers:h);
        }
        if(await store.GetAsync(key,token) is JsonNode existing)return Replay(existing);
        var claim=await store.IncrAsync(key+":claim",IdempotencyTtl,token);
        var latest=await store.GetAsync(key,token);
        if(claim!=1||latest is not null)return Replay(latest);
        var marker=new JsonObject{["processing"]=true,["requestHash"]=digest,["at"]=Now.ToUnixTimeMilliseconds(),["owner"]=Guid.NewGuid().ToString()};
        await store.SetAsync(key,marker,IdempotencyTtl,token);
        var lockKey="acp:mutation:"+id;
        var lease=new JsonObject{["active"]=true,["owner"]=Guid.NewGuid().ToString()};
        bool held=false;
        try
        {
            Reply result;
            var saved=new JsonObject{["requestHash"]=digest};
            if(action=="create")result=await Create(who.Id,body,idem,req.Headers["Request-Id"].ToString(),token);
            else
            {
                if(await Owned() is null)return missing;
                var old=await store.GetAsync(lockKey,token);
                held=old is null?await store.AddAsync(lockKey,lease,SessionTtl,token):
                    (bool?)old["active"]==false&&await store.CompareAndSetAsync(lockKey,old,lease,SessionTtl,token);
                if(!held)return Error(409,"payment_in_progress","Another operation on this checkout is in progress");
                if(await Owned() is not JsonObject rec)return missing;
                result=await Change(g,who,action,rec,body,token);
                saved["revision"]=(int)rec["revision"]!;
            }
            if(result.Cache)
            {
                saved["status"]=result.Status;saved["body"]=result.Body.DeepClone();
                saved["headers"]=result.Headers?.DeepClone()??new JsonObject();saved["createdAt"]=Now.ToUnixTimeMilliseconds();
                await store.SetAsync(key,saved,IdempotencyTtl,token);
            }
            return result;
        }
        finally
        {
            using var cleanup=new CancellationTokenSource(TimeSpan.FromSeconds(5));
            if(held)
            {
                var released=Copy(lease);released["active"]=false;
                await store.CompareAndSetAsync(lockKey,lease,released,TimeSpan.FromSeconds(1),cleanup.Token);
            }
            if(JsonNode.DeepEquals(marker,await store.GetAsync(key,cleanup.Token)))
            {
                await store.DeleteAsync(key,cleanup.Token);
                await store.DeleteAsync(key+":claim",cleanup.Token);
            }
        }
    }

    /// <summary>Mount authenticated create, get, edit, cancel and complete endpoints at startup.</summary>
    public AcpSurface Mount(AgentGateway gateway,string prefix="/checkout_sessions")
    {
        if(RequireAp2&&engine.Ap2 is null)throw new ArgumentException("The payment engine needs an AP2 verifier");
        if(SessionTtl<=TimeSpan.Zero||IdempotencyTtl<=TimeSpan.Zero)throw new ArgumentException("Invalid retention");
        _=Format;
        async Task Handler(HttpContext ctx,Principal who)
        {
            ctx.Response.Headers.CacheControl="private, no-store";
            var r=await Dispatch(gateway,ctx,who,prefix);
            if(r.Headers is not null)foreach(var (key,value) in r.Headers)ctx.Response.Headers[key]=Text(value);
            await AgentGateway.JsonAsync(ctx,r.Body,r.Status);
        }
        gateway.Route("POST",prefix,Handler,authenticated:true);
        gateway.Route("GET",prefix+"/*",Handler,authenticated:true);
        gateway.Route("POST",prefix+"/*",Handler,authenticated:true);
        return this;
    }
}

using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

/// <summary>Operations and versions supported by a host provider.</summary>
public sealed record AdapterCapabilities(string Name,string[] Versions,string[] Operations,bool Simulated);
/// <summary>Opaque handler reference and host-authorized dispatch. Never include an instrument.</summary>
public sealed record DispatchInput(string OperationId,string IdempotencyKey,Money Amount,string Payee,string HandlerId,string? Description);
/// <summary>Only a definitive refusal permits releasing a reservation immediately.</summary>
public sealed record DispatchResult(bool Ok,string? ProviderReference=null,string? Status=null,bool Definitive=false,string? Reason=null);
/// <summary>Authoritative processor response for a previous attempt.</summary>
public sealed record PaymentEvidence(string State,Money? Amount=null,string? Detail=null);

/// <summary>Implement this interface inside the merchant's trust boundary.</summary>
public interface IPaymentMethod
{
    /// <summary>Provider-supplied handler reference.</summary>
    string HandlerId { get; }
    /// <summary>Whether the provider deduplicates dispatches by key.</summary>
    bool Idempotent { get; }
    /// <summary>Stable method name and supported operations.</summary>
    AdapterCapabilities Capabilities { get; }
    /// <summary>Request one authorization or capture.</summary>
    ValueTask<DispatchResult> DispatchAsync(DispatchInput input,CancellationToken token);
    /// <summary>Retrieve evidence by key, optionally with a reference.</summary>
    ValueTask<PaymentEvidence> StatusAsync(string key,string? reference,CancellationToken token);
}
/// <summary>Optional additional receipt archive. The authoritative journal is still required.</summary>
public interface IReceiptStore
{
    /// <summary>Private lookup. Keep the principal ID for authorization.</summary>
    ValueTask<JsonObject?> GetAsync(string operationId,CancellationToken token);
    /// <summary>Save a finalized merchant receipt.</summary>
    ValueTask SaveAsync(JsonObject receipt,CancellationToken token);
}
/// <summary>Verify both AP2 mandates against an exact total and one merchant.</summary>
public interface IPaymentConsentVerifier
{
    /// <summary>Stable merchant identifier.</summary>
    string MerchantId { get; }
    /// <summary>Return the verified checkout hash and receipt references, or refuse the operation.</summary>
    ValueTask<JsonObject> VerifyPairAsync(JsonObject mandates,Money total,JsonArray items,CancellationToken token);
}

/// <summary>A process-local simulator for development and explicit sandbox tests.</summary>
public sealed class SandboxMethod(IEnumerable<string>? behaviors=null,string handlerId="sandbox-handler",bool allowInProduction=false):IPaymentMethod
{
    private readonly Lock sync=new();
    private readonly Queue<string> pending=new(behaviors??[]);
    private readonly Dictionary<string,(DispatchInput Input,DispatchResult Result)> ledger=new();
    private readonly List<DispatchInput> calls=[];
    private bool Blocked=>!allowInProduction && (Environment.GetEnvironmentVariable("NODE_ENV")=="production" ||
        Environment.GetEnvironmentVariable("ASPNETCORE_ENVIRONMENT")?.Equals("Production",StringComparison.OrdinalIgnoreCase)==true ||
        Environment.GetEnvironmentVariable("DOTNET_ENVIRONMENT")?.Equals("Production",StringComparison.OrdinalIgnoreCase)==true);
    /// <inheritdoc/>
    public string HandlerId=>handlerId;
    /// <inheritdoc/>
    public bool Idempotent=>true;
    /// <inheritdoc/>
    public AdapterCapabilities Capabilities=>new("sandbox",["1"],["dispatch","status"],true);
    /// <summary>Snapshot of all simulated dispatch attempts.</summary>
    public DispatchInput[] Dispatches{get{lock(sync)return [..calls];}}
    /// <summary>Simulated successful captures.</summary>
    public int Captures{get{lock(sync)return ledger.Count;}}
    /// <inheritdoc/>
    public ValueTask<DispatchResult> DispatchAsync(DispatchInput input,CancellationToken token)
    {
        if(Blocked)return ValueTask.FromResult(new DispatchResult(false,Definitive:true,Reason:"SandboxMethod is simulated and refuses to run in production"));
        lock(sync)
        {
            calls.Add(input);
            if(ledger.TryGetValue(input.IdempotencyKey,out var prior))return ValueTask.FromResult(prior.Result);
            pending.TryDequeue(out var behavior);
            if(behavior=="fail-before")return ValueTask.FromResult(new DispatchResult(false,Definitive:true,Reason:"sandbox: declined before processing"));
            if(behavior=="fail-ambiguous")return ValueTask.FromResult(new DispatchResult(false,Reason:"sandbox: connection lost, outcome unknown"));
            var result=new DispatchResult(true,$"sbx_{ledger.Count+1}","captured");
            ledger[input.IdempotencyKey]=(input,result);
            if(behavior=="commit-then-drop")throw new IOException("sandbox: response dropped after commit");
            return ValueTask.FromResult(result);
        }
    }
    /// <inheritdoc/>
    public ValueTask<PaymentEvidence> StatusAsync(string key,string? reference,CancellationToken token)
    {
        lock(sync)return ValueTask.FromResult(!Blocked&&ledger.TryGetValue(key,out var item)
            ?new PaymentEvidence("captured",item.Input.Amount)
            :new PaymentEvidence("unknown",Detail:"no record for that idempotency key"));
    }
}

/// <summary>Durable payment orchestration. The host authorizes callers and resolves prices.</summary>
public sealed class PaymentsEngine(IStateStore store,IReadOnlyList<IPaymentMethod> methods)
{
    /// <summary>Shared, single-owner operation journal.</summary>
    public OperationJournal Journal{get;init;}=new(store);
    /// <summary>Optional archive, in addition to state-backed evidence.</summary>
    public IReceiptStore? Receipts{get;init;}
    /// <summary>Host limits on tool invocation.</summary>
    public ToolPolicy? Policy{get;init;}
    /// <summary>Require a different human approver before dispatch.</summary>
    public ApprovalGate? Approvals{get;init;}
    /// <summary>Shared spend limits.</summary>
    public SpendBudget? Budget{get;init;}
    /// <summary>Require verified mandates when configured.</summary>
    public IPaymentConsentVerifier? Ap2{get;init;}
    /// <summary>Clock for receipt timestamps.</summary>
    public TimeProvider Clock{get;init;}=TimeProvider.System;
    /// <summary>Resolve a named method, defaulting to the first configured adapter.</summary>
    public IPaymentMethod Method(string? name=null)
    {
        if(methods.Count==0)throw new InvalidOperationException("No payment method is configured on this host");
        if(string.IsNullOrEmpty(name))return methods[0];
        return methods.FirstOrDefault(m=>m.Capabilities.Name==name)??throw new ArgumentException(
            $"Unsupported payment method '{name}' (configured: {string.Join(", ",methods.Select(m=>m.Capabilities.Name))})");
    }
    private static string Terms(string id)=>"payments:engine:terms:"+id;
    private static string Outcome(string id)=>"payments:engine:outcome:"+id;
    private string Now()=>SpendBudget.Stamp(Clock.GetUtcNow());
    internal static string Encode(string key)=>Uri.EscapeDataString(key).Replace("%21","!").Replace("%27","'").Replace("%28","(").Replace("%29",")").Replace("%2A","*");
    private static string Txt(JsonNode? data,string key)=>(string?)data?[key]??"";
    private static string Fallback(string id)=>id.StartsWith("pay:",StringComparison.Ordinal)?id[4..]:id;
    private static JsonObject Uncertain(string id,string note)=>new(){["result"]="needs-reconcile",["operationId"]=id,["note"]=note};
    private static JsonObject Declined(string note)=>new(){["result"]="declined",["note"]=note};
    private static JsonObject Failed(string note)=>new(){["result"]="failed",["note"]=note,["definitive"]=true};
    private static JsonObject Unknown(string note)=>new(){["result"]="still-unknown",["note"]=note};
    private ValueTask Save(JsonObject receipt,string key,string? method,CancellationToken token)=>
        store.SetAsync(Outcome(Txt(receipt,"operationId")),new JsonObject{["receipt"]=receipt.DeepClone(),["providerKey"]=key,["method"]=method},token:token);

    /// <summary>Trusted lookup. Verify the owner and remove principalId before returning to a caller.</summary>
    public async ValueTask<JsonObject?> ReceiptAsync(string id,CancellationToken token=default)
    {
        if(Receipts!=null&&await Receipts.GetAsync(id,token) is {} hosted)return hosted.DeepClone().AsObject();
        return (await store.GetAsync(Outcome(id),token))?["receipt"]?.DeepClone().AsObject();
    }
    private JsonObject Evidence(JsonObject row,PaymentEvidence status,string merchant,Money amount,string? reference)
    {
        var receipt=new JsonObject{["operationId"]=Txt(row,"id"),["principalId"]=Txt(row,"principalId"),["status"]=status.State,
            ["payee"]=merchant,["total"]=(status.Amount??amount).ToJson(),["at"]=Now(),
            ["nextAction"]="Reconciled from provider evidence.",["supportReference"]=Txt(row,"id")};
        if(reference!=null)receipt["providerReference"]=reference;
        return receipt;
    }
    private async ValueTask<JsonObject?> Recover(JsonObject row,string payee,Money total,string? method,CancellationToken token)
    {
        var id=Txt(row,"id");
        var saved=await store.GetAsync(Terms(id),token);
        var prior=await store.GetAsync(Outcome(id),token);
        var key=(string?)prior?["providerKey"]??(string?)saved?["providerKey"]??Fallback(id);
        var name=(string?)prior?["method"]??(string?)saved?["method"]??method;
        var reference=(string?)saved?["providerReference"]??(string?)prior?["receipt"]?["providerReference"]??(string?)row["resultRef"];
        var status=await Method(name).StatusAsync(key,reference,token);
        if(status.State is not ("authorized" or "captured" or "failed" or "refunded"))return null;
        var receipt=Evidence(row,status,(string?)saved?["merchant"]??payee,saved?["total"] is {} m?Money.Read(m):total,reference);
        await Save(receipt,key,name,token);
        return receipt;
    }
    private async ValueTask<JsonObject?> Replay(JsonObject row,string merchant,Money total,string? method,CancellationToken token)
    {
        var id=Txt(row,"id");
        var state=Txt(row,"status");
        switch(state)
        {
            case "pending":return null;
            case "running":return Uncertain(id,"Another worker is processing this payment");
            case "unknown":return Uncertain(id,"A previous attempt has an unknown outcome; reconcile against the provider before paying again");
            case "cancelled":return Declined("This payment was cancelled");
            case "failed":
            case "reconciled" when (string?)row["reconciledAs"]=="failed":
                var note=state=="failed"?"This payment already failed definitively":"This payment failed definitively at the provider (reconciled)";
                if((string?)row["error"] is {} reason)note+=": "+reason;
                return Failed(note+". Start a new operation with a new idempotency key.");
            case "reconciled" when (string?)row["reconciledAs"]!="succeeded":
                return Uncertain(id,"This payment was reconciled without a definite outcome; check the provider before paying again");
        }
        var receipt=await ReceiptAsync(id,token);
        if(receipt==null)
        {
            try{receipt=await Recover(row,merchant,total,method,token);}
            catch(Exception)when(!token.IsCancellationRequested){receipt=null;}
        }
        if(receipt==null||Txt(receipt,"status")=="unknown")
            return Uncertain(id,"This payment completed, but its receipt is unavailable and the provider could not confirm the outcome; reconcile against the provider before paying again");
        if(Txt(receipt,"status")=="failed")return Failed("The provider reports that this payment failed after it was accepted. Start a new operation with a new idempotency key.");
        return new JsonObject{["result"]="already-paid",["receipt"]=receipt};
    }
    private static string Hold(JsonObject row)=>Txt(row,"id")+":"+row["attempt"];
    private async ValueTask Close(JsonObject row,string outcome)
    {
        if(Budget==null)return;
        try{await Budget.ReconcileAsync(Hold(row),outcome);}
        catch(InvalidOperationException ex)when(ex.Message=="Reservation is missing or already closed"){}
    }
    /// <summary>Compute the approval identity for this payment.</summary>
    public static string Fingerprint(JsonObject input)
    {
        var terms=input.DeepClone().AsObject();
        terms["currency"]=Money.Read(terms["total"]).Format.Code;
        terms.Remove("metadata");
        return PaymentRules.TermsFingerprint(terms);
    }
    /// <summary>Submit immutable, host-priced terms. A lost result requires reconciliation.</summary>
    public async ValueTask<JsonObject> PayAsync(Principal principal,JsonObject input,CancellationToken token=default)
    {
        var raw=Txt(input,"idempotencyKey");
        if(string.IsNullOrWhiteSpace(raw))throw new ArgumentException("A payment needs a stable idempotency key");
        var amount=Money.Read(input["total"]);
        var fp=Fingerprint(input);
        var tool=Txt(input,"tool");
        var merchant=Txt(input,"merchant");
        var method=(string?)input["method"];
        var decision=Policy?.Decide(tool,principal);
        if(decision?.Effect==PolicyEffect.Deny)return Declined($"Policy {decision.Reason}: no payment was attempted");
        if(decision?.Effect==PolicyEffect.Ask&&Approvals==null)return Declined($"Policy {decision.Reason}: a human approval is required but no approval channel is configured");
        JsonObject? proof=null;
        if(Ap2!=null)
        {
            if(input["mandates"] is not JsonObject mandates)return Declined("AP2: fresh Checkout and Payment Mandates are required for this payment");
            try{proof=await Ap2.VerifyPairAsync(mandates,amount,input["items"]!.AsArray(),token);}
            catch(ArgumentException ex){return Declined("AP2: "+ex.Message);}
            if(string.IsNullOrEmpty(Txt(proof,"checkoutHash")))return Declined("AP2: missing consent hash");
        }
        string scope=Arguments.HashArguments(new JsonArray("agentgate.payments.v2",principal.Id,Ap2?.MerchantId))[..16];
        var id="pay2:"+scope+":"+Encode(raw);
        string key=id,legacy="pay:"+raw;
        if((string?)(await Journal.GetAsync(legacy,token:token))?["principalId"]==principal.Id)
        {
            if(await Journal.GetAsync(id,token:token)!=null)
                return Uncertain(legacy,"Both a 2.0.1 and a scoped record exist for this key and owner; reconcile against the provider before paying again");
            id=legacy;key=raw;
        }
        if(proof!=null)
        {
            var consent="payments:ap2:consent:"+Txt(proof,"checkoutHash");
            if(!await store.AddAsync(consent,new JsonObject{["operationId"]=id,["at"]=Clock.GetUtcNow().ToUnixTimeMilliseconds()},token:token)&&
               (string?)(await store.GetAsync(consent,token))?["operationId"]!=id)
                return Declined("AP2: this signed consent was already redeemed by another payment operation; present fresh mandates");
        }
        if(id!=legacy)await Journal.FenceLegacyIdAsync(legacy,token);
        var args=new JsonObject{["action"]=Txt(input,"action"),["merchant"]=merchant,["total"]=amount.ToTerms(),["fingerprint"]=fp};
        JsonObject row;
        try{row=(await Journal.BeginAsync(tool,args,principal,id,true,token)).Record;}
        catch(OperationConflictException){return Declined($"Idempotency key '{raw}' was already used with different terms");}
        if(await Replay(row,merchant,amount,method,token) is {} prior)return prior;
        if(Approvals!=null)
        {
            var approval=await Approvals.CheckAsync(principal,tool,args,independent:true,token:token);
            if(Txt(approval,"kind")=="pending")return new JsonObject{["result"]="needs-approval",["approvalId"]=Txt(approval,"id"),["approvalUrl"]=Txt(approval,"url"),["fingerprint"]=fp};
            if(Txt(approval,"kind")!="approved")
            {
                await Journal.FailAsync(id,"approval denied",token);
                return Declined("The payment was denied");
            }
        }
        var provider=Method(method);
        var name=provider.Capabilities.Name;
        token.ThrowIfCancellationRequested();
        JsonObject claim;
        try{claim=await Journal.StartAsync(id);}
        catch(OperationTransitionException){return Uncertain(id,"Another worker is processing this payment");}
        var terms=new JsonObject{["merchant"]=merchant,["total"]=amount.ToJson(),["fingerprint"]=fp,["method"]=name,["providerKey"]=key,["idempotencyKey"]=raw};
        if(proof!=null)terms["ap2"]=proof.DeepClone();
        try
        {
            await store.SetAsync(Terms(id),terms,token:token);
            if (Budget != null) await Budget.ReserveAsync(Hold(claim),principal.Id,id,amount,token:token);
            token.ThrowIfCancellationRequested();
        }
        catch (BudgetExceededException ex)
        {
            await Journal.FailAsync(id,"budget: "+ex.Message);
            return Declined("Spend limit reached: "+ex.Message);
        }
        catch
        {
            await Journal.InterruptPaymentAsync(claim, dispatched:false);
            throw;
        }
        if(Policy!=null&&!Policy.Consume(tool,principal,decision?.Rule))
        {
            await Close(row,"released");
            await Journal.FailAsync(id,"policy: the permitted use was exhausted by a concurrent call",token);
            return Declined("Policy: the permitted use was exhausted by a concurrent call; nothing was dispatched");
        }
        DispatchResult result;
        try{result=await provider.DispatchAsync(new(id,key,amount,merchant,provider.HandlerId,(string?)input["description"]),token);}
        catch(Exception)
        {
            await Journal.MarkUnknownAsync(id,"dispatch threw");
            return Uncertain(id,"The payment result is unknown; it will be reconciled, not retried blindly");
        }
        // Keep recording a definitive result even after the client disconnects.
        if(!result.Ok&&result.Definitive)
        {
            await Journal.FailAsync(id,result.Reason??"declined");
            await Close(row,"released");
            return Failed(result.Reason??"declined");
        }
        if(!result.Ok||result.Status is not ("captured" or "authorized")||string.IsNullOrEmpty(result.ProviderReference))
        {
            var reason=result.Reason??"Unverified dispatch";
            await Journal.MarkUnknownAsync(id,reason);
            return Uncertain(id,"Unverified result: "+reason);
        }
        terms["providerReference"]=result.ProviderReference;
        var receipt=new JsonObject{["operationId"]=id,["principalId"]=principal.Id,["supportReference"]=id,["payee"]=merchant,["status"]=result.Status,
            ["total"]=amount.ToJson(),["at"]=Now(),["providerReference"]=result.ProviderReference,
            ["nextAction"]=result.Status=="captured"?"Nothing further is needed.":"The payment is authorized; capture completes it."};
        try
        {
            await store.SetAsync(Terms(id),terms,TimeSpan.FromDays(1));
            await Save(receipt,key,name,CancellationToken.None);
            await Journal.SucceedAsync(id,result.ProviderReference);
        }
        catch
        {
            await Journal.InterruptPaymentAsync(claim, dispatched:true);
            return Uncertain(id,"Payment evidence could not be saved. Check the provider before paying again.");
        }
        await Close(row,"settled");
        if(Receipts!=null)await Receipts.SaveAsync(receipt.DeepClone().AsObject(),CancellationToken.None);
        return new JsonObject{["result"]="paid",["receipt"]=receipt};
    }

    /// <summary>Recover a lost response or refresh the evidence for an existing success without redispatching.</summary>
    public async ValueTask<JsonObject> ReconcileAsync(string id,CancellationToken token=default)
    {
        var row=await Journal.GetAsync(id,token:token);
        if(row==null)return Unknown("No operation with that id");
        var terms=await store.GetAsync(Terms(id),token);
        JsonObject? receipt;
        if(Txt(row,"status")=="succeeded"||Txt(row,"status")=="reconciled"&&Txt(row,"reconciledAs")=="succeeded")
        {
            var prior=await ReceiptAsync(id,token);
            var merchant=(string?)terms?["merchant"]??(string?)prior?["payee"];
            var total=terms?["total"]??prior?["total"];
            if(merchant==null||total==null)return Unknown("Neither the terms nor a receipt are recorded for this operation; repeat the payment call with the same idempotency key and terms to recover its outcome from the provider");
            try{receipt=await Recover(row,merchant,Money.Read(total),null,token);}
            catch(Exception)when(!token.IsCancellationRequested){return Unknown("The provider could not be asked");}
            if(receipt==null)return Unknown("The provider does not know yet; try again later");
        }
        else if(Txt(row,"status")=="unknown")
        {
            if(terms==null)return Unknown($"Terms were not recorded; support must check the provider by idempotency key '{id}'");
            var key=(string?)terms["providerKey"]??Fallback(id);
            var method=(string?)terms["method"];
            var reference=(string?)terms["providerReference"];
            var proof=await Method(method).StatusAsync(key,reference,token);
            if(proof.State=="failed")
            {
                await Journal.ReconcileAsync(id,"failed",note:proof.Detail,token:token);
                await Close(row,"released");
                return new JsonObject{["result"]="failed",["note"]=proof.Detail??"The provider reports failure"};
            }
            if(proof.State is not ("authorized" or "captured" or "refunded"))return Unknown("The provider does not know yet; try again later");
            receipt=Evidence(row,proof,Txt(terms,"merchant"),Money.Read(terms["total"]),reference);
            await Save(receipt,key,method,token);
            await Journal.ReconcileAsync(id,"succeeded",reference,token:token);
            await Close(row,"settled");
        }
        else return Unknown($"Operation is {row["status"]}, nothing to reconcile");
        if(Receipts!=null)await Receipts.SaveAsync(receipt.DeepClone().AsObject(),token);
        bool failed=Txt(receipt,"status")=="failed";
        return new JsonObject{["result"]=failed?"failed":"succeeded",["receipt"]=receipt,["note"]=failed
            ?"The journal recorded success but the provider now reports failure; the recorded outcome was updated and needs review"
            :"Provider reports "+Txt(receipt,"status")};
    }
}

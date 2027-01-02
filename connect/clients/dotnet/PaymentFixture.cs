using AgentGate.Connect;
using System.Text.Json.Nodes;
using AgentGate.Connect.Payments;
using System.Text.Json;
sealed partial class Consumer
{
    private sealed class StatusFixture(IPaymentMethod provider, JsonObject status) : IPaymentMethod
    {
        public string HandlerId => provider.HandlerId;
        public bool Idempotent => provider.Idempotent;
        public AdapterCapabilities Capabilities => provider.Capabilities;
        public ValueTask<DispatchResult> DispatchAsync(DispatchInput input, CancellationToken token) =>
            provider.DispatchAsync(input, token);
        public ValueTask<PaymentEvidence> StatusAsync(string key, string? reference, CancellationToken token) =>
            ValueTask.FromResult(new PaymentEvidence((string)status["state"]!,
                status["amount"] is { } amount ? Money.Read(amount, allowZero: true) : null));
    }

    private sealed class ReceiptSnapshot(JsonObject receipt) : IReceiptStore
    {
        public ValueTask SaveAsync(JsonObject value, CancellationToken token) => ValueTask.CompletedTask;
        public ValueTask<JsonObject?> GetAsync(string id, CancellationToken token) =>
            ValueTask.FromResult((string?)receipt["operationId"] == id ? receipt : null);
    }

    private sealed class FaultStore(IStateStore inner, string point, bool after, bool persistent) : IStateStore
    {
        private bool fired;
        private bool sticky = persistent && point is "reference" or "outcome";
        internal void Recover() => sticky = false;
        public bool TakeIsAtomic => inner.TakeIsAtomic;
        public async ValueTask SetAsync(string key, JsonNode? value, TimeSpan? ttl, CancellationToken token)
        {
            string? here = key.StartsWith("payments:engine:outcome:", StringComparison.Ordinal) ? "outcome" :
                key.StartsWith("payments:engine:terms:", StringComparison.Ordinal)
                    ? (value?["providerReference"] == null ? "terms" : "reference") : null;
            if ((!fired || sticky) && here == point)
            {
                fired = true;
                if (after) await inner.SetAsync(key, value, ttl, token);
                throw new IOException("injected record failure");
            }
            await inner.SetAsync(key, value, ttl, token);
        }
        public ValueTask<JsonNode?> GetAsync(string key, CancellationToken token) => inner.GetAsync(key, token);
        public ValueTask DeleteAsync(string key, CancellationToken token) => inner.DeleteAsync(key, token);
        public ValueTask<JsonNode?> TakeAsync(string key, CancellationToken token) => inner.TakeAsync(key, token);
        public async ValueTask<bool> AddAsync(string key, JsonNode? value, TimeSpan? ttl, CancellationToken token)
        {
            var added = await inner.AddAsync(key, value, ttl, token);
            if (added && !fired && point == "budget-index" && key.StartsWith("payments:budget:live:", StringComparison.Ordinal))
            {
                fired = true;
                throw new IOException("injected record failure");
            }
            return added;
        }
        public ValueTask<bool> CompareAndSetAsync(string key, JsonNode? expected, JsonNode? value,
            TimeSpan? ttl, CancellationToken token) => inner.CompareAndSetAsync(key, expected, value, ttl, token);
        public ValueTask<long> IncrAsync(string key, TimeSpan? ttl, CancellationToken token) => inner.IncrAsync(key, ttl, token);
        public ValueTask<string[]> ListAsync(string prefix, CancellationToken token) => inner.ListAsync(prefix, token);
        public ValueTask ClearAsync(CancellationToken token) => inner.ClearAsync(token);
    }

    private static Principal PaymentUser(string name)=>new(name,name,name switch
    {
        "viewer"=>["payments:read"],"buyer"=>["payments:pay"],_=>["payments:read","payments:pay"]
    });
    private async Task<object> PaymentChecks(JsonObject c)
    {
        var method=new SandboxMethod(c["behaviors"]?.AsArray().Select(s=>(string)s!));
        var limits = c["limits"].Deserialize<SpendLimit[]>() ?? throw new JsonException();
        var gate=(bool?)c["approvals"]==true?new ApprovalGate(store,new(Url:id=>Site+"/consent/"+id)):null;
        var policy=c["rule"] is JsonObject rule?
            new ToolPolicy([new PolicyRule(Enum.Parse<PolicyEffect>((string)rule["effect"]!,true),(string?)rule["tool"],MaxUses:(int?)rule["maxUses"])]):null;
        IStateStore state = (string?)c["fault"] is string point
            ? new FaultStore(store, point, (bool?)c["afterWrite"] == true, (bool?)c["persistFault"] == true) : store;
        var budget=new SpendBudget(state,limits);
        IPaymentMethod provider = c["evidence"] is JsonObject status ? new StatusFixture(method, status) : method;
        var engine = new PaymentsEngine(state, [provider])
        {
            Budget = budget, Approvals = gate, Policy = policy,
            Receipts = c["archive"] is JsonObject receipt ? new ReceiptSnapshot(receipt) : null,
        };
        var g=new AgentGateway(new("Merchant",Site,BasePath:"/api",Verify:(k,_)=>ValueTask.FromResult(k is "alice" or "bob" or "buyer" or "viewer"?PaymentUser(k):null)));
        new PaymentsSurface(engine,"Café 🥐",new CatalogPrice(new Dictionary<string,Money>{{"茶",new Money(125,new MoneyFormat("USD",2))}},"v7")).Mount(g);
        string? approval=null,id=null;
        List<object?> steps=[];
        foreach(var s in c["steps"]!.AsArray().Select(x=>x!.AsObject()))
        {
            switch((string?)s["action"])
            {
                case "pay":
                    JsonObject r;
                    try { r=await engine.PayAsync(PaymentUser((string)s["caller"]!),s["input"]!.AsObject()); }
                    catch (IOException e) when (e.Message == "injected record failure")
                    {
                        steps.Add("storage-error");
                        break;
                    }
                    id=(string?)r["operationId"]??(string?)r["receipt"]?["operationId"]??id;
                    approval=(string?)r["approvalId"]??approval;
                    steps.Add(r);break;
                case "reconcile":
                    (state as FaultStore)?.Recover();
                    steps.Add(await engine.ReconcileAsync((string?)s["id"]??id!));break;
                case "decide":
                    steps.Add((string?)(await gate!.DecideAsync(approval!,(string)s["decision"]!,PaymentUser("reviewer")))?["status"]);break;
                case "http":
                    var res=JsonSerializer.SerializeToNode(await Exchange(g,s))!;
                    steps.Add(new{status=(int)res["status"]!,body=JsonNode.Parse((string)res["body"]!)});break;
            }
        }
        return new{steps,total=await budget.WindowTotalAsync("USD"),captures=method.Captures,
            dispatches=method.Dispatches.Select(x=>new{idempotencyKey=x.IdempotencyKey,amount=x.Amount.ToJson()})};
    }
}

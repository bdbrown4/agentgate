using System.Globalization;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

/// <summary>Limits are in minor units per currency, shared by the whole store namespace.</summary>
public sealed record SpendLimit(string Currency,int Decimals,long? PerOperation=null,long? PerWindow=null,long WindowSeconds=86400);
/// <summary>No valid hold could be created under the configured limits.</summary>
public sealed class BudgetExceededException(string reason) : InvalidOperationException(reason);
/// <summary>Atomic state-backed holds with configurable windows and exact currency binding.</summary>
public sealed class SpendBudget
{
    private readonly IStateStore store;
    private readonly Dictionary<string,SpendLimit> limits;
    private readonly string prefix;
    private readonly bool allowOther;
    private readonly TimeProvider clock;
    /// <summary>Use a dedicated store prefix per policy. Unconfigured assets are refused when limits exist.</summary>
    public SpendBudget(IStateStore store,IEnumerable<SpendLimit> limits,string prefix="payments:budget:",
        bool allowUnconfiguredCurrencies=false,TimeProvider? clock=null)
    {
        this.store=store;
        this.prefix=prefix;
        this.clock=clock??TimeProvider.System;
        this.limits=limits.ToDictionary(l=>l.Currency,StringComparer.Ordinal);
        allowOther=allowUnconfiguredCurrencies;
        foreach (var l in this.limits.Values)
        {
            _=new MoneyFormat(l.Currency,l.Decimals);
            if (l.WindowSeconds is <1 or >9000000000 || l.PerOperation is <0 or >Money.MaxMinor || l.PerWindow is <0 or >Money.MaxMinor)
                throw new ArgumentException("Invalid budget limit");
        }
    }
    private SpendLimit? Limit(string code)
    {
        if (limits.TryGetValue(code,out var limit)) return limit;
        if (limits.Count>0 && !allowOther)
            throw new BudgetExceededException($"No budget is configured for {code}; add a limit or set allowUnconfiguredCurrencies");
        return null;
    }
    private string Key(string id)=>prefix+"reservation:"+id;
    private string IndexKey(string code)=>prefix+"live:"+code;
    internal static string Stamp(DateTimeOffset d)=>d.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ",CultureInfo.InvariantCulture);
    private async ValueTask<JsonArray> Index(string currency,string? id,CancellationToken token)
    {
        var key=IndexKey(currency);
        for(int pass=0;pass<12;pass++)
        {
            var prior=(JsonArray?)await store.GetAsync(key,token);
            if (prior is not null && (id is null || prior.Any(x=>(string?)x==id)))return prior;
            var ids=prior?.DeepClone().AsArray()??new JsonArray();
            if(prior is null)
            {
                var head=Key("");
                foreach(var path in await store.ListAsync(head,token))
                    if(!path.EndsWith(":lock",StringComparison.Ordinal))ids.Add(path[head.Length..]);
            }
            if(id!=null&&!ids.Any(x=>(string?)x==id))ids.Add(id);
            if(prior is null?await store.AddAsync(key,ids,token:token):
                await store.CompareAndSetAsync(key,prior,ids,token:token))return ids;
        }
        throw new BudgetExceededException("Could not record reservation in the live index");
    }

    private async ValueTask<(long Total,string? Last)> Live(string currency,CancellationToken token)
    {
        long span=Limit(currency)?.WindowSeconds??86400;
        var start=Stamp(DateTimeOffset.FromUnixTimeSeconds(clock.GetUtcNow().ToUnixTimeSeconds()/span*span));
        var ids=await Index(currency,null,token);
        JsonArray keep=new();
        long total=0;
        string? last=null,order=null;
        foreach(var node in ids)
        {
            string id=(string)node!;
            var row=await store.GetAsync(Key(id),token);
            if(row==null||(string?)row["state"]=="released"||(string?)row["amount"]?["format"]?["code"]!=currency)continue;
            if((string?)row["state"]=="settled"&&(string?)row["settledAt"] is string at&&string.CompareOrdinal(at,start)<0)continue;
            keep.Add(id);
            total=checked(total+Money.Read(row["amount"]).Minor);
            var pos=(string?)row["createdAt"]+":"+id;
            if(string.CompareOrdinal(pos,order)>0){order=pos;last=id;}
        }
        if(keep.Count!=ids.Count)await store.CompareAndSetAsync(IndexKey(currency),ids,keep,token:token);
        return(total,last);
    }

    /// <summary>Book a hold exactly once. Release it on definitive failure or settle on success.</summary>
    public async ValueTask<JsonObject> ReserveAsync(string id,string principalId,string operationId,Money amount,
        int ttlSeconds=900,CancellationToken token=default)
    {
        if (amount.Minor<=0||id.Length==0||principalId.Length==0||operationId.Length==0||ttlSeconds<1)
            throw new ArgumentException("Invalid reservation");
        var code=amount.Format.Code;
        var limit=Limit(code);
        if(limit!=null&&limit.Decimals!=amount.Format.Decimals)
            throw new BudgetExceededException($"Budget for {code} is configured with {limit.Decimals} decimals, amount has {amount.Format.Decimals}");
        if(amount.Minor>limit?.PerOperation)
            throw new BudgetExceededException($"Amount {amount.Minor} exceeds the per-operation cap {limit.PerOperation} {code}");
        var key=Key(id);
        JsonObject Replay(JsonObject old)
        {
            if ((string?)old["principalId"]!=principalId||(string?)old["operationId"]!=operationId||Money.Read(old["amount"])!=amount)
                throw new BudgetExceededException($"Reservation {id} already exists with different terms");
            return old;
        }
        if(await store.GetAsync(key,token) is JsonObject same)return Replay(same);
        var guard=key+":lock";
        var won=await store.IncrAsync(guard,TimeSpan.FromSeconds(10),token)==1;
        try
        {
            if(await store.GetAsync(key,token) is JsonObject previous)return Replay(previous);
            if(!won)throw new BudgetExceededException($"Reservation {id} is being created by another worker");
            var now=clock.GetUtcNow();
            JsonObject record=new(){["id"]=id,["principalId"]=principalId,["operationId"]=operationId,["amount"]=amount.ToJson(),
                ["state"]="held",["createdAt"]=Stamp(now),["expiresAt"]=Stamp(now.AddSeconds(ttlSeconds))};
            await store.SetAsync(key,record,TimeSpan.FromSeconds(ttlSeconds+60L),token);
            try
            {
                await Index(code,id,token);
                if(limit?.PerWindow is long cap)
                {
                    for(int i=0;i<3;i++)
                    {
                        var(total,last)=await Live(code,token);
                        if(total<=cap)break;
                        if(last!=id||i==2)throw new BudgetExceededException($"Window cap {cap} {code} would be exceeded ({total} held)");
                        await Task.Delay(10,token);
                    }
                }
                return record;
            }
            catch
            {
                await ReleaseAsync(id);
                throw;
            }
        }
        finally{if(won)await store.DeleteAsync(guard);}
    }

    /// <summary>Include unsettled holds from older windows.</summary>
    public async ValueTask<long> WindowTotalAsync(string currency,CancellationToken token=default)=>(await Live(currency,token)).Total;
    /// <summary>Available spend in the current window or null if uncapped.</summary>
    public async ValueTask<Money?> RemainingAsync(string currency,CancellationToken token=default)
    {
        var l=Limit(currency);
        if(l?.PerWindow is not long cap)return null;
        return new Money(Math.Max(0,cap-await WindowTotalAsync(currency,token)),new MoneyFormat(currency,l.Decimals));
    }
    /// <summary>Close a held reservation using a provider-confirmed outcome.</summary>
    public async ValueTask<JsonObject> ReconcileAsync(string id,string outcome,CancellationToken token=default)
    {
        if(outcome is not ("settled" or "released"))throw new ArgumentException("Unknown outcome");
        for(int i=0;i<5;i++)
        {
            var key=Key(id);
            if(await store.GetAsync(key,token) is not JsonObject current||(string?)current["state"]!="held")
                throw new InvalidOperationException("Reservation is missing or already closed");
            var next=current.DeepClone().AsObject();
            next["state"]=outcome;
            TimeSpan? ttl=null;
            if(outcome=="settled")
            {
                var now=clock.GetUtcNow();
                next["settledAt"]=Stamp(now);
                var span=Limit(Money.Read(next["amount"]).Format.Code)?.WindowSeconds??86400;
                ttl=TimeSpan.FromSeconds(span-now.ToUnixTimeSeconds()%span+60);
            }
            if(await store.CompareAndSetAsync(key,current,next,ttl,token))return next;
        }
        throw new InvalidOperationException("Reservation changed concurrently");
    }
    /// <summary>Keep the amount in spend until the currency window rolls over.</summary>
    public ValueTask<JsonObject> SettleAsync(string id,CancellationToken token=default)=>ReconcileAsync(id,"settled",token);
    /// <summary>Release a hold without recording spend.</summary>
    public ValueTask<JsonObject> ReleaseAsync(string id,CancellationToken token=default)=>ReconcileAsync(id,"released",token);
    /// <summary>Add matching currencies without conversion.</summary>
    public static Money? Total(IEnumerable<Money> amounts)=>amounts.Aggregate<Money,Money?>(null,(total,value)=>total==null?value:total+value);
}

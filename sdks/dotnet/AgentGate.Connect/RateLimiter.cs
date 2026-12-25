using System.Globalization;
using System.Net;
using Microsoft.AspNetCore.Http;

namespace AgentGate.Connect;

/// <summary>Remaining requests and the absolute reset time in Unix milliseconds.</summary>
public sealed record RateDecision(bool Ok, long Limit, long Remaining, long ResetAt)
{
    internal long RetryAfterMs => Math.Max(0, ResetAt - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    internal bool Apply(HttpContext c)
    {
        var h = c.Response.Headers;
        h["X-RateLimit-Limit"] = Limit.ToString(CultureInfo.InvariantCulture);
        h["X-RateLimit-Remaining"] = Remaining.ToString(CultureInfo.InvariantCulture);
        h["X-RateLimit-Reset"] = ((ResetAt + 999) / 1000).ToString(CultureInfo.InvariantCulture);
        if (!Ok) h.RetryAfter = Math.Max(1, (RetryAfterMs + 999) / 1000).ToString(CultureInfo.InvariantCulture);
        return Ok;
    }
}

/// <summary>Local quotas or shared atomic counters with a local fallback during a store outage.</summary>
public sealed class RateLimiter : IQuota
{
    private readonly Lock sync = new();
    private readonly Dictionary<string, (long Count, long Reset, long Order)> local = new();
    private readonly Dictionary<string, int> checking = new();
    private long sequence;
    private readonly int limit;
    private readonly long window;
    private readonly bool trustProxy;
    private readonly IStateStore? store;
    internal (int Max, long WindowMs, bool TrustProxy, bool Shared) ReviewOptions => (limit, window, trustProxy, store != null);

    /// <summary>Enable trustProxy only if the nearest proxy appends its observed client address.</summary>
    public RateLimiter(int max = 120, int windowMs = 60000, IStateStore? store = null, bool trustProxy = false)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(max, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(windowMs, 1);
        (limit, window, this.store, this.trustProxy) = (max, windowMs, store, trustProxy);
    }

    private RateDecision Result(long count, long reset) => new(count <= limit, limit, Math.Max(0, limit - count), reset);

    /// <summary>Spend one request in a local window.</summary>
    public RateDecision Check(string key) => Check(key, 1);

    private RateDecision Check(string key, int units)
    {
        lock (sync)
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (!local.TryGetValue(key, out var b) || b.Reset <= now) b = (0, now + window, ++sequence);
            b.Count += units;
            local[key] = b;
            if (local.Count > 10000)
            {
                foreach (var k in local.Where(pair => pair.Value.Reset <= now).Select(pair => pair.Key).ToArray())
                    local.Remove(k);
                if (local.Count > 10000) local.Remove(local.Where(p => p.Key != key).MinBy(p => p.Value.Order).Key);
            }
            return Result(b.Count, b.Reset);
        }
    }

    /// <summary>Atomically spend a quota across workers within an aligned window.</summary>
    public ValueTask<RateDecision> CheckSharedAsync(string key, CancellationToken cancel = default) =>
        ChargeAsync(key, 1, cancel);

    private async Task<long> SpendAsync(string id, int units, TimeSpan ttl, CancellationToken token)
    {
        if (units == 1) return await store!.IncrAsync(id, ttl, token);
        // Reserve a whole batch before dispatch. Single requests retain the
        // atomic increment fast path and share the same counter and window.
        for (var step = 0; step < 64; step++)
        {
            token.ThrowIfCancellationRequested();
            var prior = await store!.GetAsync(id, token);
            var next = checked(((long?)prior ?? 0) + units);
            if (prior == null
                ? await store.AddAsync(id, next, ttl, token)
                : await store.CompareAndSetAsync(id, prior, next, token: token))
                return next;
        }
        return limit + 1L;
    }

    private async ValueTask<RateDecision> ChargeAsync(string key, int units, CancellationToken cancel)
    {
        if (store != null)
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var start = now - now % window;
            var reset = start + window;
            var ttl = TimeSpan.FromSeconds((reset - now + 999) / 1000 + 1);
            try
            {
                var id = "rate:" + key + ":" + start.ToString(CultureInfo.InvariantCulture);
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
                deadline.CancelAfter(TimeSpan.FromMilliseconds(500));
                var token = deadline.Token;
                var spend = Task.Run(() => SpendAsync(id, units, ttl, token), token);
                return Result(await spend.WaitAsync(token), reset);
            }
            catch (Exception) when (!cancel.IsCancellationRequested) { }
        }
        return Check(key, units);
    }

    internal IPAddress? ClientAddress(HttpContext c)
    {
        var address = c.Connection.RemoteIpAddress;
        if (trustProxy)
        {
            var h = c.Request.Headers;
            var raw = h["X-Forwarded-For"].ToString().Split(',', StringSplitOptions.TrimEntries |
                StringSplitOptions.RemoveEmptyEntries).LastOrDefault() ?? h["X-Real-IP"].ToString().Trim();
            if (IPAddress.TryParse(raw, out var ip)) address = ip;
            else if (IPEndPoint.TryParse(raw, out var endpoint)) address = endpoint.Address;
        }
        if (address?.IsIPv4MappedToIPv6 == true) return address.MapToIPv4();
        return address;
    }

    private string Address(HttpContext c) =>
        ClientAddress(c) is { } ip ? "ip:" + ip : "unattributed";

    private static string Bucket(Principal? p, string address) =>
        p is { Anonymous: false, Id.Length: > 0 } ? "principal:" + AgentGateway.Digest(p.Id) : "failed:" + address;

    /// <inheritdoc/>
    public async ValueTask<bool> CheckAsync(HttpContext context, Principal? principal, bool authenticatedRoute)
    {
        var address = Address(context);
        var key = authenticatedRoute && AgentGateway.Credential(context).Length > 0 ? Bucket(principal, address) : address;
        return (await CheckSharedAsync(key, context.RequestAborted)).Apply(context);
    }

    internal async ValueTask<(Principal? Caller, RateDecision Decision)> Admit(
        HttpContext c, bool gated, bool known, Func<HttpContext, ValueTask<Principal?>> identify, int units)
    {
        var token = AgentGateway.Credential(c);
        var address = Address(c);
        if (!gated || token.Length == 0 || known)
        {
            var key = known ? "key:" + AgentGateway.Digest(token)[..16] : address;
            var quota = await ChargeAsync(key, units, c.RequestAborted);
            return (quota.Ok && gated ? await identify(c) : null, quota);
        }

        var capacity = address == "unattributed" ? 64 : Math.Min(64, limit);
        lock (sync)
        {
            var pending = checking.GetValueOrDefault(address);
            if (pending >= capacity)
                return (null, new(false, limit, 0, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 1000));
            checking[address] = pending + 1;
        }
        try
        {
            Principal? caller;
            try { caller = await identify(c); }
            catch (IdentityProviderUnavailableException) { throw; }
            catch (Exception) when (!c.RequestAborted.IsCancellationRequested)
            {
                var failed = await ChargeAsync("failed:" + address, units, c.RequestAborted);
                if (failed.Ok) throw;
                return (null, failed);
            }
            return (caller, await ChargeAsync(Bucket(caller, address), units, c.RequestAborted));
        }
        finally { lock (sync) { if (--checking[address] == 0) checking.Remove(address); } }
    }
}

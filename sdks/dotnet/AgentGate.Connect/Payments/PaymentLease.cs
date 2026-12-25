using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

/// <summary>Storage contention or a lost lease. No new payment may be attempted under this lease.</summary>
public sealed class PaymentBusyException() : InvalidOperationException("A payment worker is busy. Retry this request with the same key.");

// One owner token per attempt. An expired worker can neither remove nor renew
// its successor's lock. Release leaves a short, immediately reclaimable marker.
internal sealed class PaymentLease : IAsyncDisposable
{
    private readonly IStateStore store;
    private readonly string key;
    private readonly JsonObject owner;
    private readonly TimeSpan duration;
    private readonly CancellationTokenSource stop = new();
    private Task? renewals;
    private volatile bool lost;
    private bool committed;

    private PaymentLease(IStateStore store, string key, TimeSpan duration, JsonObject? marker)
    {
        (this.store, this.key, this.duration) = (store, key, duration);
        owner = marker?.DeepClone().AsObject() ?? new JsonObject();
        owner["owner"] = Guid.NewGuid().ToString();
    }

    internal static bool Reclaimable(JsonNode value) => value is JsonObject obj &&
        (AgentGateway.Str(obj["status"]) == "released" || obj["active"] is JsonValue v &&
            v.TryGetValue<bool>(out bool active) && !active);

    internal static async ValueTask<PaymentLease?> AcquireAsync(IStateStore store, string key, TimeSpan duration,
        CancellationToken token, TimeSpan? renewEvery = null, JsonObject? marker = null)
    {
        var lease = new PaymentLease(store, key, duration, marker);
        try
        {
            var prior = await store.GetAsync(key, token);
            if (prior != null && !Reclaimable(prior))
            { lease.stop.Dispose(); return null; }
            bool won;
            try
            {
                won = prior == null ? await store.AddAsync(key, lease.owner, duration, token)
                    : await store.CompareAndSetAsync(key, prior, lease.owner, duration, token);
            }
            catch (Exception) when (!token.IsCancellationRequested)
            {
                if (!JsonNode.DeepEquals(lease.owner, await store.GetAsync(key, token))) throw;
                won = true;
            }
            // A transparent retry after a lost acknowledgement may return false.
            if (!won && !JsonNode.DeepEquals(lease.owner, await store.GetAsync(key, token)))
            { lease.stop.Dispose(); return null; }
            if (renewEvery is { } interval) lease.renewals = lease.RenewAsync(interval);
            return lease;
        }
        catch
        {
            await lease.DisposeAsync();
            throw;
        }
    }

    private async Task RenewAsync(TimeSpan interval)
    {
        try
        {
            while (true)
            {
                await Task.Delay(interval, stop.Token);
                await EnsureAsync(stop.Token);
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        catch (Exception ex)
        {
            lost = true;
            AgentGateway.LogFailure(null, "payment lease renewal", ex);
        }
    }

    internal async ValueTask EnsureAsync(CancellationToken token)
    {
        for (int attempt = 0; !lost && !committed; attempt++)
        {
            try
            {
                if (await store.CompareAndSetAsync(key, owner, owner, duration, token)) return;
                lost = true;
            }
            catch (Exception) when (attempt < 2 && !token.IsCancellationRequested) { await Task.Delay(20, token); }
        }
        throw new PaymentBusyException();
    }

    internal async ValueTask CommitAsync(JsonObject value, TimeSpan ttl)
    {
        await stop.CancelAsync();
        if (renewals != null) await renewals;
        if (lost || committed) throw new PaymentBusyException();
        for (int attempt = 0; ; attempt++)
        {
            try
            {
                if (!await store.CompareAndSetAsync(key, owner, value, ttl) &&
                    !JsonNode.DeepEquals(await store.GetAsync(key), value)) throw new PaymentBusyException();
                committed = true;
                return;
            }
            catch (Exception ex) when (attempt < 2 && ex is not PaymentBusyException) { await Task.Delay(20 << attempt); }
        }
    }

    public async ValueTask DisposeAsync()
    {
        await stop.CancelAsync();
        if (renewals != null) await renewals;
        stop.Dispose();
        if (committed) return;
        var released = new JsonObject { ["status"] = "released" };
        for (int attempt = 0; ; attempt++)
        {
            try
            {
                await store.CompareAndSetAsync(key, owner, released, TimeSpan.FromSeconds(1));
                return;
            }
            catch (Exception ex)
            {
                if (attempt == 2)
                {
                    AgentGateway.LogFailure(null, "payment lease release", ex);
                    return;
                }
                await Task.Delay(10 << attempt);
            }
        }
    }
}

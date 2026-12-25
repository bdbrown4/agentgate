using AgentGate.Connect;
using System.Text.Json.Nodes;

// In-memory fault injection. Never contacts an external service.
internal sealed class ProbeStore(TimeProvider? clock = null) : IStateStore, IDisposable
{
    private readonly MemoryStore inner = new(clock, TimeSpan.Zero);

    public Action<string, string, JsonNode?>? Before { get; set; }
    public Action<string, string, JsonNode?>? After { get; set; }
    public bool TakeIsAtomic => true;
    public void Dispose() => inner.Dispose();
    public ValueTask<JsonNode?> GetAsync(string key, CancellationToken token = default)
    {
        Before?.Invoke("get", key, null);
        return inner.GetAsync(key, token);
    }
    public async ValueTask SetAsync(string key, JsonNode? value, TimeSpan? ttl = null, CancellationToken token = default)
    {
        Before?.Invoke("set", key, value);
        await inner.SetAsync(key, value, ttl, token);
        After?.Invoke("set", key, value);
    }
    public async ValueTask<bool> AddAsync(string key, JsonNode? value, TimeSpan? ttl = null, CancellationToken token = default)
    {
        Before?.Invoke("add", key, value);
        var inserted = await inner.AddAsync(key, value, ttl, token);
        if (inserted) After?.Invoke("add", key, value);
        return inserted;
    }
    public async ValueTask<bool> CompareAndSetAsync(string key, JsonNode? expected, JsonNode? value,
        TimeSpan? ttl = null, CancellationToken token = default)
    {
        Before?.Invoke("cas", key, value);
        var updated = await inner.CompareAndSetAsync(key, expected, value, ttl, token);
        if (updated) After?.Invoke("cas", key, value);
        return updated;
    }
    public ValueTask DeleteAsync(string key, CancellationToken token = default)
    {
        Before?.Invoke("delete", key, null);
        return inner.DeleteAsync(key, token);
    }
    public ValueTask<JsonNode?> TakeAsync(string key, CancellationToken token = default)
    {
        Before?.Invoke("take", key, null);
        return inner.TakeAsync(key, token);
    }
    public ValueTask<long> IncrAsync(string key, TimeSpan? ttl = null, CancellationToken token = default)
    {
        Before?.Invoke("increment", key, null);
        return inner.IncrAsync(key, ttl, token);
    }
    public ValueTask<string[]> ListAsync(string prefix = "", CancellationToken token = default)
        => inner.ListAsync(prefix, token);
    public ValueTask ClearAsync(CancellationToken token = default) => inner.ClearAsync(token);
}

internal sealed class ManualClock : TimeProvider
{
    private long ms = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(Interlocked.Read(ref ms));
    public void Advance(TimeSpan interval) => Interlocked.Add(ref ms, (long)interval.TotalMilliseconds);
}

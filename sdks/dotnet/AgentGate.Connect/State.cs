using System.Globalization;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

/// <summary>Shared JSON state. Expiry is absolute. A null TTL retains the old
/// deadline on conditional updates and stores other new values indefinitely.</summary>
public interface IStateStore
{
    /// <summary>Approvals and OAuth require atomic consumption.</summary>
    bool TakeIsAtomic { get; }
    /// <summary>Return a detached JSON value or null for a missing or expired key.</summary>
    ValueTask<JsonNode?> GetAsync(string key, CancellationToken token = default);
    /// <summary>Create or replace a value.</summary>
    ValueTask SetAsync(string key, JsonNode? value, TimeSpan? ttl = null, CancellationToken token = default);
    /// <summary>Delete a value if present.</summary>
    ValueTask DeleteAsync(string key, CancellationToken token = default);
    /// <summary>Consume a live record at most once.</summary>
    ValueTask<JsonNode?> TakeAsync(string key, CancellationToken token = default);
    /// <summary>Insert only when no live value exists.</summary>
    ValueTask<bool> AddAsync(string key, JsonNode? value, TimeSpan? ttl = null, CancellationToken token = default);
    /// <summary>Replace a live value only if it still matches the expectation.</summary>
    ValueTask<bool> CompareAndSetAsync(string key, JsonNode? expected, JsonNode? value,
        TimeSpan? ttl = null, CancellationToken token = default);
    /// <summary>Atomically increment an integer. Only a new window receives a TTL.</summary>
    ValueTask<long> IncrAsync(string key, TimeSpan? ttl = null, CancellationToken token = default);
    /// <summary>Sorted live keys with a literal prefix.</summary>
    ValueTask<string[]> ListAsync(string prefix = "", CancellationToken token = default);
    /// <summary>Remove all keys in this store's dedicated namespace.</summary>
    ValueTask ClearAsync(CancellationToken token = default);
}

/// <summary>Optional ordered bulk reads. Missing or expired keys return null.
/// Each returned value is independent, including repeated keys.</summary>
public interface IBatchStateStore : IStateStore
{
    /// <summary>Return one isolated value for each requested key in the same order.</summary>
    ValueTask<JsonNode?[]> GetManyAsync(IReadOnlyList<string> keys, CancellationToken token = default);
}

internal static class StoreValues
{
    public static long? Milliseconds(TimeSpan? duration)
    {
        if (!duration.HasValue) return null;
        if (duration.Value < TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(duration));
        return Math.Max(1, (long)Math.Round(duration.Value.TotalMilliseconds, MidpointRounding.AwayFromZero));
    }

    public static long? Deadline(long now, TimeSpan? duration) => now + Milliseconds(duration);
    // State may wrap an entire already validated argument tree in more than
    // one envelope. Leave bounded headroom above the transport depth.
    private static readonly System.Text.Json.JsonSerializerOptions Options = new() { MaxDepth = 256 };
    public static string Encode(JsonNode? value) => value?.ToJsonString(Options) ?? "null";
    public static JsonNode? Decode(string? raw) => raw == null ? null :
        JsonNode.Parse(raw, documentOptions: new() { MaxDepth = 256, AllowDuplicateProperties = false });
    public static bool Same(string raw, JsonNode? expected) => JsonNode.DeepEquals(Decode(raw), expected);
}

/// <summary>Thread-safe process-local state with a priority queue for lazy and idle cleanup.</summary>
public sealed class MemoryStore : IBatchStateStore, IDisposable
{
    private sealed record Entry(string Raw, long? Until);
    private readonly Dictionary<string, Entry> entries = new(StringComparer.Ordinal);
    private readonly PriorityQueue<string, long> queue = new();
    private readonly Lock sync = new();
    private readonly TimeProvider clock;
    private readonly ITimer? timer;
    private long Now => clock.GetUtcNow().ToUnixTimeMilliseconds();

    /// <summary>Pass a clock for deterministic tests and a zero interval to disable idle sweeps.</summary>
    public MemoryStore(TimeProvider? clock = null, TimeSpan? pruneInterval = null)
    {
        this.clock = clock ?? TimeProvider.System;
        var interval = pruneInterval ?? TimeSpan.FromMinutes(1);
        if (interval > TimeSpan.Zero)
            timer = this.clock.CreateTimer(static state => ((MemoryStore)state!).Prune(), this, interval, interval);
    }

    /// <summary>Stop idle pruning without changing how reads enforce expiry.</summary>
    public void Dispose() => timer?.Dispose();
    /// <inheritdoc/>
    public bool TakeIsAtomic => true;
    /// <summary>Total entries retained before the next cleanup.</summary>
    public int RetainedEntries { get { lock (sync) return entries.Count; } }

    /// <summary>Return the number of records actually removed, ignoring stale deadlines.</summary>
    public int Prune()
    {
        lock (sync)
        {
            var before = entries.Count;
            var now = Now;
            while (queue.TryPeek(out var key, out var end) && end <= now)
            {
                queue.Dequeue();
                if (entries.TryGetValue(key, out var value) && value.Until == end) entries.Remove(key);
            }
            return before - entries.Count;
        }
    }

    private Entry? Live(string key)
    {
        if (!entries.TryGetValue(key, out var entry)) return null;
        if (entry.Until == null || Now < entry.Until) return entry;
        entries.Remove(key);
        return null;
    }

    private void Put(string key, string raw, TimeSpan? ttl, Entry? old = null)
    {
        var end = StoreValues.Deadline(Now, ttl) ?? old?.Until;
        entries[key] = new(raw, end);
        if (end.HasValue && end != old?.Until) queue.Enqueue(key, end.Value);
        Prune();
    }

    /// <inheritdoc/>
    public ValueTask<JsonNode?> GetAsync(string key, CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        lock (sync) return ValueTask.FromResult(StoreValues.Decode(Live(key)?.Raw));
    }

    /// <inheritdoc/>
    public ValueTask<JsonNode?[]> GetManyAsync(IReadOnlyList<string> keys, CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        var values = new string?[keys.Count];
        lock (sync)
        {
            for (var i = 0; i < values.Length; i++) values[i] = Live(keys[i])?.Raw;
        }
        return ValueTask.FromResult(Array.ConvertAll(values, StoreValues.Decode));
    }

    /// <inheritdoc/>
    public ValueTask SetAsync(string key, JsonNode? value, TimeSpan? ttl = null, CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        lock (sync) Put(key, StoreValues.Encode(value), ttl);
        return ValueTask.CompletedTask;
    }

    /// <inheritdoc/>
    public ValueTask DeleteAsync(string key, CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        lock (sync) entries.Remove(key);
        return ValueTask.CompletedTask;
    }

    /// <inheritdoc/>
    public ValueTask<JsonNode?> TakeAsync(string key, CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        lock (sync)
        {
            var prior = Live(key);
            entries.Remove(key);
            return ValueTask.FromResult(StoreValues.Decode(prior?.Raw));
        }
    }

    /// <inheritdoc/>
    public ValueTask<bool> AddAsync(string key, JsonNode? value, TimeSpan? ttl = null, CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        lock (sync)
        {
            if (Live(key) != null) return ValueTask.FromResult(false);
            Put(key, StoreValues.Encode(value), ttl);
            return ValueTask.FromResult(true);
        }
    }

    /// <inheritdoc/>
    public ValueTask<bool> CompareAndSetAsync(string key, JsonNode? expected, JsonNode? value,
        TimeSpan? ttl = null, CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        lock (sync)
        {
            var old = Live(key);
            if (old == null || !StoreValues.Same(old.Raw, expected)) return ValueTask.FromResult(false);
            Put(key, StoreValues.Encode(value), ttl, old);
            return ValueTask.FromResult(true);
        }
    }

    /// <inheritdoc/>
    public ValueTask<long> IncrAsync(string key, TimeSpan? ttl = null, CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        lock (sync)
        {
            var old = Live(key);
            long next = old == null ? 1 : checked(long.Parse(old.Raw, CultureInfo.InvariantCulture) + 1);
            Put(key, next.ToString(CultureInfo.InvariantCulture), old == null ? ttl : null, old);
            return ValueTask.FromResult(next);
        }
    }

    /// <inheritdoc/>
    public ValueTask<string[]> ListAsync(string prefix = "", CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        lock (sync)
        {
            Prune();
            return ValueTask.FromResult(entries.Keys.Where(key => key.StartsWith(prefix, StringComparison.Ordinal))
                .Order(StringComparer.Ordinal).ToArray());
        }
    }

    /// <inheritdoc/>
    public ValueTask ClearAsync(CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        lock (sync)
        {
            entries.Clear();
            queue.Clear();
        }
        return ValueTask.CompletedTask;
    }
}

using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using StackExchange.Redis;

namespace AgentGate.Connect;

/// <summary>Shared state in a dedicated namespace of an application-owned Redis 6+ database.
/// Uses SCAN for literal prefixes and one-key scripts for atomic mutations.</summary>
public sealed class RedisStateStore : IBatchStateStore
{
    private readonly IDatabase db;
    private readonly string prefix;

    /// <summary>Supply a raw database and a distinct prefix for each environment.
    /// WithKeyPrefix wrappers cannot safely scope raw SCAN commands and are refused.
    /// Keep the supplied multiplexer alive while the gateway is running.</summary>
    public RedisStateStore(IDatabase database, string prefix = "agentgate:")
    {
        ArgumentException.ThrowIfNullOrEmpty(prefix);
        this.prefix = prefix;
        db = database ?? throw new ArgumentNullException(nameof(database));
        if (db.GetType().Namespace == typeof(StackExchange.Redis.KeyspaceIsolation.DatabaseExtensions).Namespace)
            throw new ArgumentException("Use the raw Redis database and pass a dedicated namespace to RedisStateStore instead of WithKeyPrefix.",
                nameof(database));
    }

    /// <inheritdoc/>
    public bool TakeIsAtomic => true;

    private async Task<RedisResult> Command(string name, CancellationToken token, params object[] parameters)
    {
        token.ThrowIfCancellationRequested();
        return await db.ExecuteAsync(name, parameters).WaitAsync(token);
    }

    private async Task<string?> Raw(string key, CancellationToken token) =>
        (string?)await db.StringGetAsync(prefix + key).WaitAsync(token);

    /// <inheritdoc/>
    public async ValueTask<JsonNode?[]> GetManyAsync(IReadOnlyList<string> keys, CancellationToken token = default)
    {
        var result = new JsonNode?[keys.Count];
        var offset = 0;
        foreach (var chunk in keys.Chunk(256))
        {
            token.ThrowIfCancellationRequested();
            var names = Array.ConvertAll(chunk, k => (RedisKey)(prefix + k));
            var rows = await db.StringGetAsync(names).WaitAsync(token);
            foreach (var row in rows) result[offset++] = StoreValues.Decode((string?)row);
        }
        return result;
    }

    /// <inheritdoc/>
    public async ValueTask<JsonNode?> GetAsync(string key, CancellationToken token = default) =>
        StoreValues.Decode(await Raw(key, token));

    private async Task<bool> Write(string key, JsonNode? value, TimeSpan? ttl, bool nx, CancellationToken token)
    {
        List<object> args = [(RedisKey)(prefix + key), StoreValues.Encode(value)];
        if (StoreValues.Milliseconds(ttl) is long ms) args.AddRange(["PX", ms]);
        if (nx) args.Add("NX");
        var reply = await Command("SET", token, args.ToArray());
        return !reply.IsNull;
    }

    /// <inheritdoc/>
    public async ValueTask SetAsync(string key, JsonNode? value, TimeSpan? ttl = null, CancellationToken token = default)
    {
        await Write(key, value, ttl, false, token);
    }

    /// <inheritdoc/>
    public async ValueTask DeleteAsync(string key, CancellationToken token = default)
    {
        await Command("DEL", token, (RedisKey)(prefix + key));
    }

    /// <inheritdoc/>
    public async ValueTask<bool> AddAsync(string key, JsonNode? value, TimeSpan? ttl = null, CancellationToken token = default) =>
        await Write(key, value, ttl, true, token);

    /// <inheritdoc/>
    public async ValueTask<JsonNode?> TakeAsync(string key, CancellationToken token = default)
    {
        const string take = """
            local v=redis.call('GET',KEYS[1])
            if v then redis.call('DEL',KEYS[1]) end
            return v
            """;
        return StoreValues.Decode((string?)await Command("EVAL", token, take, 1, (RedisKey)(prefix + key)));
    }

    private static string Ttl(TimeSpan? duration) =>
        StoreValues.Milliseconds(duration)?.ToString(CultureInfo.InvariantCulture) ?? "";

    /// <inheritdoc/>
    public async ValueTask<bool> CompareAndSetAsync(string key, JsonNode? expected, JsonNode? value,
        TimeSpan? ttl = null, CancellationToken token = default)
    {
        var raw = await Raw(key, token);
        if (raw == null || !StoreValues.Same(raw, expected)) return false;
        const string replace = """
            if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
            if ARGV[3]=='' then redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL')
            else redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3]) end
            return 1
            """;
        return (long)await Command("EVAL", token, replace, 1, (RedisKey)(prefix + key), raw, StoreValues.Encode(value), Ttl(ttl)) == 1;
    }

    /// <inheritdoc/>
    public async ValueTask<long> IncrAsync(string key, TimeSpan? ttl = null, CancellationToken token = default)
    {
        const string incr = """
            local n=redis.call('INCR',KEYS[1])
            if n==1 and ARGV[1]~='' then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end
            return n
            """;
        return (long)await Command("EVAL", token, incr, 1, (RedisKey)(prefix + key), Ttl(ttl));
    }

    private async IAsyncEnumerable<string[]> Scan(string literal,
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken token)
    {
        var pattern = Regex.Replace(literal, @"[\\*?\[\]]", m => "\\" + m.Value) + "*";
        var cursor = "0";
        do
        {
            var reply = (RedisResult[]?)await Command("SCAN", token, cursor, "MATCH", pattern, "COUNT", 128);
            if (reply?.Length != 2 || (string?)reply[0] is not { } next || (string[]?)reply[1] is not { } keys)
                throw new InvalidOperationException("Invalid Redis scan response.");
            cursor = next;
            yield return keys.Where(k => k.StartsWith(literal, StringComparison.Ordinal)).ToArray();
        } while (cursor != "0");
    }

    /// <inheritdoc/>
    public async ValueTask<string[]> ListAsync(string prefix = "", CancellationToken token = default)
    {
        HashSet<string> keys = new(StringComparer.Ordinal);
        await foreach (var batch in Scan(this.prefix + prefix, token))
            foreach (var key in batch) keys.Add(key[this.prefix.Length..]);
        return keys.Order(StringComparer.Ordinal).ToArray();
    }

    /// <inheritdoc/>
    public async ValueTask ClearAsync(CancellationToken token = default)
    {
        await foreach (var batch in Scan(prefix, token))
            foreach (var group in batch.Chunk(128)) await Command("DEL", token, group.Select(key => (object)(RedisKey)key).ToArray());
    }
}

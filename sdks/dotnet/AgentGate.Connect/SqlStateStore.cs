using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Atomic state over SQLite 3.35+ or PostgreSQL. The application
/// supplies a factory for a new connection from its provider's pool.</summary>
public sealed class SqlStateStore : IBatchStateStore
{
    private readonly Func<DbConnection> connect;
    private readonly string table;
    private readonly bool sqlite;
    private readonly SemaphoreSlim gate = new(1, 1);
    private readonly SemaphoreSlim sqliteGate = new(1, 1);
    private volatile bool ready;
    private int writes;
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private SqlStateStore(Func<DbConnection> connect, string table, bool sqlite)
    {
        if (!Regex.IsMatch(table, @"\A[A-Za-z_][A-Za-z0-9_]{0,62}\z"))
            throw new ArgumentException("Invalid state table name.", nameof(table));
        this.connect = connect ?? throw new ArgumentNullException(nameof(connect));
        this.table = table;
        this.sqlite = sqlite;
    }

    /// <summary>Use a file database or a named shared in-memory database with a keeper connection.</summary>
    public static SqlStateStore SQLite(Func<DbConnection> connect, string table = "agentgate_state") =>
        new(connect, table, true);

    /// <summary>Use a dedicated PostgreSQL state table, created on first access if missing.</summary>
    public static SqlStateStore Postgres(Func<DbConnection> connect, string table = "agentgate_state") =>
        new(connect, table, false);

    /// <inheritdoc/>
    public bool TakeIsAtomic => true;

    private string PruneSql => $"""
        DELETE FROM {table} WHERE expires_at<=@p0 AND key IN
            (SELECT key FROM {table} WHERE expires_at<=@p0 LIMIT @p1)
        RETURNING key
        """;

    /// <summary>Remove up to the requested number of expired rows. Writes also
    /// perform bounded housekeeping. Reads never need the writer lock.</summary>
    public async ValueTask<int> PruneAsync(int limit = 128, CancellationToken token = default)
    {
        if (limit is < 1 or > 5000) throw new ArgumentOutOfRangeException(nameof(limit));
        return (await Run(PruneSql, token, Now, (long)limit)).Count;
    }

    private async Task<List<string>> Run(string sql, CancellationToken token, params object?[] values)
    {
        if (sql.StartsWith("SELECT", StringComparison.Ordinal) || sql.StartsWith("WITH", StringComparison.Ordinal))
            return await Execute(sql, token, values);
        // SQLite has one writer at a time. Avoid holding pool connections while
        // waiting locally, and leave cross-process locking to the database.
        if (sqlite) await sqliteGate.WaitAsync(token);
        try
        {
            if (sql != PruneSql && (Interlocked.Increment(ref writes) & 63) == 1)
            {
                try { await Execute(PruneSql, token, [Now, 128L]); }
                catch (DbException error) when (!token.IsCancellationRequested)
                {
                    System.Diagnostics.Trace.TraceWarning("AgentGate expiry sweep failed: {0}", error.GetType().Name);
                }
            }
            return await Execute(sql, token, values);
        }
        finally { if (sqlite) sqliteGate.Release(); }
    }

    private async Task EnsureTable(DbConnection db, CancellationToken token)
    {
        // Never ask a read/write-only runtime role for CREATE on an existing table.
        // Table names were checked against a conservative ASCII identifier grammar.
        async Task<bool> Exists()
        {
            await using var exists = db.CreateCommand();
            exists.CommandText = sqlite
                ? $"SELECT name FROM sqlite_schema WHERE type='table' AND name='{table}' COLLATE NOCASE"
                : $"SELECT to_regclass('{table}')::text";
            return await exists.ExecuteScalarAsync(token) is string;
        }
        if (await Exists()) return;
        await using var init = db.CreateCommand();
        init.CommandText = $"CREATE TABLE IF NOT EXISTS {table} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)";
        try { await init.ExecuteNonQueryAsync(token); }
        catch (DbException error) when (!sqlite && error.SqlState is "23505" or "42P07")
        {
            // A different worker may have committed the table after our lookup.
            if (!await Exists()) throw;
        }
    }

    private async Task<List<string>> Execute(string sql, CancellationToken token, object?[] values)
    {
        await using var db = connect();
        if (db.State == ConnectionState.Closed) await db.OpenAsync(token);
        if (!ready)
        {
            await gate.WaitAsync(token);
            try
            {
                if (!ready)
                {
                    await EnsureTable(db, token);
                    ready = true;
                }
            }
            finally { gate.Release(); }
        }
        // With SQLite, implicit commit at the end of a RETURNING reader can
        // report SQLITE_BUSY outside the provider's command retry window.
        await using var transaction = sqlite && !sql.StartsWith("SELECT", StringComparison.Ordinal)
            && !sql.StartsWith("WITH", StringComparison.Ordinal)
            ? await db.BeginTransactionAsync(IsolationLevel.Serializable, token) : null;
        await using var command = db.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = sql;
        for (var i = 0; i < values.Length; i++)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = $"@p{i}";
            parameter.DbType = values[i] is string ? DbType.String : DbType.Int64;
            parameter.Value = values[i] ?? DBNull.Value;
            command.Parameters.Add(parameter);
        }
        List<string> rows = [];
        await using (var reader = await command.ExecuteReaderAsync(token))
        {
            while (await reader.ReadAsync(token)) rows.Add(reader.GetString(0));
        }
        if (transaction != null) await transaction.CommitAsync(token);
        return rows;
    }

    private async ValueTask<string?> Raw(string key, CancellationToken token)
    {
        var now = Now;
        var rows = await Run($"SELECT value FROM {table} WHERE key=@p0 AND (expires_at IS NULL OR expires_at>@p1)",
            token, key, now);
        return rows.FirstOrDefault();
    }

    /// <inheritdoc/>
    public async ValueTask<JsonNode?[]> GetManyAsync(IReadOnlyList<string> keys, CancellationToken token = default)
    {
        var result = new JsonNode?[keys.Count];
        var now = Now;
        int offset = 0;
        foreach (var chunk in keys.Chunk(256))
        {
            var values = string.Join(",", chunk.Select((_, index) => $"({index},@p{index + 1})"));
            var rows = await Run($"""
                WITH requested(ord,name) AS (VALUES {values})
                SELECT COALESCE(t.value,'null') FROM requested r
                LEFT JOIN {table} t ON t.key=r.name AND (t.expires_at IS NULL OR t.expires_at>@p0)
                ORDER BY r.ord
                """, token, [now, .. chunk]);
            if (rows.Count != chunk.Length) throw new InvalidDataException("Incomplete state response.");
            foreach (var row in rows) result[offset++] = StoreValues.Decode(row);
        }
        return result;
    }

    /// <inheritdoc/>
    public async ValueTask<JsonNode?> GetAsync(string key, CancellationToken token = default) =>
        StoreValues.Decode(await Raw(key, token));

    /// <inheritdoc/>
    public async ValueTask SetAsync(string key, JsonNode? value, TimeSpan? ttl = null, CancellationToken token = default)
    {
        await Run($"""
            INSERT INTO {table} (key,value,expires_at) VALUES (@p0,@p1,@p2)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at
            """, token, key, StoreValues.Encode(value), StoreValues.Deadline(Now, ttl));
    }

    /// <inheritdoc/>
    public async ValueTask DeleteAsync(string key, CancellationToken token = default)
    {
        await Run($"DELETE FROM {table} WHERE key=@p0", token, key);
    }

    /// <inheritdoc/>
    public async ValueTask<JsonNode?> TakeAsync(string key, CancellationToken token = default)
    {
        var rows = await Run($"DELETE FROM {table} WHERE key=@p0 AND (expires_at IS NULL OR expires_at>@p1) RETURNING value",
            token, key, Now);
        return StoreValues.Decode(rows.FirstOrDefault());
    }

    /// <inheritdoc/>
    public async ValueTask<bool> AddAsync(string key, JsonNode? value, TimeSpan? ttl = null, CancellationToken token = default)
    {
        var now = Now;
        var rows = await Run($"""
            INSERT INTO {table} (key,value,expires_at) VALUES (@p0,@p1,@p2)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at
            WHERE {table}.expires_at IS NOT NULL AND {table}.expires_at<=@p3 RETURNING key
            """, token, key, StoreValues.Encode(value), StoreValues.Deadline(now, ttl), now);
        return rows.Count == 1;
    }

    /// <inheritdoc/>
    public async ValueTask<bool> CompareAndSetAsync(string key, JsonNode? expected, JsonNode? value,
        TimeSpan? ttl = null, CancellationToken token = default)
    {
        var current = await Raw(key, token);
        if (current == null || !StoreValues.Same(current, expected)) return false;
        var now = Now;
        var rows = await Run($"""
            UPDATE {table} SET value=@p2,expires_at=COALESCE(@p4,expires_at)
            WHERE key=@p0 AND value=@p1 AND (expires_at IS NULL OR expires_at>@p3) RETURNING key
            """, token, key, current, StoreValues.Encode(value), now, StoreValues.Deadline(now, ttl));
        return rows.Count == 1;
    }

    /// <inheritdoc/>
    public async ValueTask<long> IncrAsync(string key, TimeSpan? ttl = null, CancellationToken token = default)
    {
        var now = Now;
        var expired = $"{table}.expires_at IS NOT NULL AND {table}.expires_at<=@p1";
        var rows = await Run($"""
            INSERT INTO {table} (key,value,expires_at) VALUES (@p0,'1',@p2)
            ON CONFLICT(key) DO UPDATE SET
              value=CASE WHEN {expired} THEN '1' ELSE CAST(CAST({table}.value AS BIGINT)+1 AS TEXT) END,
              expires_at=CASE WHEN {expired} THEN excluded.expires_at ELSE {table}.expires_at END
            RETURNING value
            """, token, key, now, StoreValues.Deadline(now, ttl));
        return long.Parse(rows.Single(), CultureInfo.InvariantCulture);
    }

    /// <inheritdoc/>
    public async ValueTask<string[]> ListAsync(string prefix = "", CancellationToken token = default)
    {
        var match = sqlite ? "substr(key,1,length(@p0))=@p0" : "starts_with(key,@p0)";
        var keys = await Run($"SELECT key FROM {table} WHERE {match} AND (expires_at IS NULL OR expires_at>@p1)", token, prefix, Now);
        return keys.Order(StringComparer.Ordinal).ToArray();
    }

    /// <inheritdoc/>
    public async ValueTask ClearAsync(CancellationToken token = default)
    {
        await Run($"DELETE FROM {table}", token);
    }
}

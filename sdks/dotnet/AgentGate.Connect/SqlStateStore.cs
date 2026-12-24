using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Atomic state over SQLite 3.35+ or PostgreSQL. The application
/// supplies a factory for a new connection from its provider's pool.</summary>
public sealed class SqlStateStore : IStateStore
{
    private readonly Func<DbConnection> connect;
    private readonly string table;
    private readonly bool sqlite;
    private readonly SemaphoreSlim gate = new(1, 1);
    private readonly SemaphoreSlim sqliteGate = new(1, 1);
    private volatile bool ready;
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

    private async Task<List<string>> Run(string sql, CancellationToken token, params object?[] values)
    {
        if (!sqlite) return await Execute(sql, token, values);
        // SQLite has one writer at a time. Avoid holding pool connections while
        // waiting locally, and leave cross-process locking to the database.
        await sqliteGate.WaitAsync(token);
        try { return await Execute(sql, token, values); }
        finally { sqliteGate.Release(); }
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
                    await using var init = db.CreateCommand();
                    init.CommandText = $"CREATE TABLE IF NOT EXISTS {table} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)";
                    await init.ExecuteNonQueryAsync(token);
                    ready = true;
                }
            }
            finally { gate.Release(); }
        }
        // With SQLite, implicit commit at the end of a RETURNING reader can
        // report SQLITE_BUSY outside the provider's command retry window.
        await using var transaction = sqlite && !sql.StartsWith("SELECT", StringComparison.Ordinal)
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
        if (rows.Count > 0) return rows[0];
        // A refreshed value or a new permanent row no longer satisfies this condition.
        await Run($"DELETE FROM {table} WHERE key=@p0 AND expires_at IS NOT NULL AND expires_at<=@p1", token, key, now);
        return null;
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

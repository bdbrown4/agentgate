using AgentGate.Connect;
using Microsoft.Data.Sqlite;
using Npgsql;
using StackExchange.Redis;
using StackExchange.Redis.KeyspaceIsolation;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private static async Task BatchReads(IBatchStateStore store)
    {
        await store.SetAsync("one", new JsonObject { ["field"] = "ok" });
        await store.SetAsync("two", 2);
        await store.SetAsync("expires", 3, TimeSpan.FromMilliseconds(5));
        await Task.Delay(40);
        var result = await store.GetManyAsync(["two", "missing", "one", "expires", "one"]);
        Require((int?)result[0] == 2 && result[1] == null && result[3] == null, "Missing or expired reads out of order");
        result[2]!["field"] = "mutated";
        Require((string?)result[4]?["field"] == "ok" && (string?)(await store.GetAsync("one"))?["field"] == "ok",
            "Batch results shared mutable data");
        var large = await store.GetManyAsync(Enumerable.Repeat("two", 600).ToArray());
        Require(large.Length == 600 && large.All(n => (int?)n == 2), "Batch boundary changed result order");
    }

    private static async Task SqlPrune(SqlStateStore store)
    {
        Require(await store.PruneAsync(limit: 1) == 1 && await store.PruneAsync() == 0,
            "Bounded sweep removed live keys or retained expired data");
        await store.SetAsync("finished", "task", TimeSpan.FromMilliseconds(5));
        await Task.Delay(40);
        for (int i = 0; i < 65; i++) await store.IncrAsync("counter", TimeSpan.FromMinutes(1));
        Require(await store.PruneAsync() == 0 && (int?)await store.GetAsync("counter") == 65,
            "Regular writes did not prune dead rows");
    }

    private static async Task MigrationChecks(SqlStateStore store, SqliteConnection connection)
    {
        var journal = new OperationJournal(store);
        async Task Row(string key, string value)
        {
            await using var command = connection.CreateCommand();
            command.CommandText = "INSERT INTO agentgate_state (key,value) VALUES (@k,@v)";
            command.Parameters.AddWithValue("@k", "operations:" + key);
            command.Parameters.AddWithValue("@v", value);
            await command.ExecuteNonQueryAsync();
        }

        foreach (var id in new[] { "a", "b", "z" })
            await store.SetAsync("operations:" + id, new JsonObject { ["id"] = id, ["status"] = "pending" });
        await Row("c", """{"id":42,"status":"pending"}""");
        await Row("d", """{"id":"d","status":true}""");
        await Row("e", """{"id":"e","status":"pending","detail":{"label":"unfinished\uD83D"}}""");
        await Row("f", """{"id":"f","id":"f","status":"pending"}""");
        await Row("g", """{"id":"g","status":"pending"}""");
        await Row("op:g", "incomplete");
        JsonObject report = await journal.MigrateAsync("op", apply: true);
        Require((int?)report["copied"] == 3 && (int?)report["skipped"] == 5 &&
            report["malformed"] is JsonArray { Count: 5 } && await store.GetAsync("operations:op:z") != null,
            "Bad journal record interrupted migration");
        await Row("op:pay2:damaged", """{"id":"pay2:damaged","status":0}""");
        await Row("op:fresh", """{"id":"fresh","status":"pending"}""");
        report = await journal.MigrateAsync("legacy", apply: true);
        Require((bool?)report["applied"] == false && (string?)report["blocked"]?[0]?["state"] == "unresolved" &&
            await store.GetAsync("operations:fresh") == null, "Damaged payment allowed rollback");
    }

    public static async Task StoreChecks()
    {
        using var local = new MemoryStore();
        await BatchReads(local);
        var path = Path.Combine(Path.GetTempPath(), "agentgate-" + Guid.NewGuid().ToString("N") + ".db");
        try
        {
            var options = new SqliteConnectionStringBuilder { DataSource = path, Pooling = false, DefaultTimeout = 1 };
            SqliteConnection Open() => new(options.ToString());
            var db = SqlStateStore.SQLite(Open);
            await BatchReads(db);
            await SqlPrune(db);
            await using var connection = Open();
            await connection.OpenAsync();
            await MigrationChecks(db, connection);
            await using var writer = connection.BeginTransaction(deferred: false);
            Require(await db.GetAsync("absent") == null && (int?)await db.GetAsync("counter") == 65,
                "Read required the SQLite write lock");
        }
        finally { File.Delete(path); }
        Console.WriteLine("PASS memory and SQLite ordered reads, expiry sweep and concurrent reader under write lock.");

        // Opt-in disposable test services. Never access non-loopback endpoints.
        if (Environment.GetEnvironmentVariable("AGENTGATE_TEST_STORAGE") != "1") return;
        static Uri Local(string variable)
        {
            var value = new Uri(Environment.GetEnvironmentVariable(variable)!);
            if (value.Host != "127.0.0.1" || value.Port <= 0) throw new ArgumentException("Expected disposable loopback service.");
            return value;
        }
        var redis = Local("AGENTGATE_TEST_REDIS_URL");
        using var connectionMux = await ConnectionMultiplexer.ConnectAsync(redis.Authority);
        var database = connectionMux.GetDatabase();
        try
        {
            _ = new RedisStateStore(database.WithKeyPrefix("isolated:"));
            throw new Exception("Silently used a database with an invisible SCAN prefix");
        }
        catch (ArgumentException error) when (error.Message.Contains("WithKeyPrefix")) { }
        var prefix = "ag_test_" + Guid.NewGuid().ToString("N");
        var left = new RedisStateStore(database, prefix + ":a:");
        var right = new RedisStateStore(database, prefix + ":b:");
        try
        {
            await BatchReads(left);
            await right.SetAsync("one", "other");
            await left.ClearAsync();
            Require((await left.ListAsync()).Length == 0 && (string?)await right.GetAsync("one") == "other",
                "Clearing one Redis namespace deleted another");
        }
        finally { await left.ClearAsync(); await right.ClearAsync(); }
        var pg = Local("AGENTGATE_TEST_POSTGRES_URL");
        var restricted = new NpgsqlConnectionStringBuilder
        {
            Host = pg.Host, Port = pg.Port, Username = "agquery", Database = "agentgate_fresh", SslMode = SslMode.Disable
        };
        var readWriteOnly = SqlStateStore.Postgres(() => new NpgsqlConnection(restricted.ToString()), "ag_restrict");
        await BatchReads(readWriteOnly);
        await SqlPrune(readWriteOnly);
        Console.WriteLine("PASS disposable Redis namespace, prefixed wrapper refusal and PostgreSQL role without CREATE.");
    }
}

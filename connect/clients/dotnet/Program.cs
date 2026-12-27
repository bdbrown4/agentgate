using System.Text.Json;
using System.Text.Json.Nodes;
using AgentGate.Connect;
using Microsoft.Data.Sqlite;
using Npgsql;
using StackExchange.Redis;

// Private SDK consumer. No ASP.NET host or network listener is started.
Environment.SetEnvironmentVariable("AGENTGATE_ALLOW_SANDBOX", "1");
using var consumer = new Consumer();
while (await Console.In.ReadLineAsync() is { } line)
{
    try
    {
        var result = await consumer.Execute(JsonNode.Parse(line)!.AsObject());
        Console.WriteLine(JsonSerializer.Serialize(new { result }));
    }
    catch (Exception e)
    {
        Console.Error.WriteLine(e);
        Console.WriteLine(JsonSerializer.Serialize(new { error = e.GetType().Name }));
    }
}

sealed partial class Consumer : IDisposable
{
    private IStateStore store = null!;
    private ConnectionMultiplexer? redis;

    public void Dispose()
    {
        (store as IDisposable)?.Dispose();
        redis?.Dispose();
        redis = null;
    }

    private async Task<bool> Open(string kind, string ns)
    {
        static string Env(string name) => Environment.GetEnvironmentVariable("AGENTGATE_TEST_" + name)!;
        Dispose();
        switch (kind)
        {
            case "memory": store = new MemoryStore(); break;
            case "sqlite":
                var file = new SqliteConnectionStringBuilder { DataSource = Env("SQLITE"), Pooling = false };
                store = SqlStateStore.SQLite(() => new SqliteConnection(file.ToString()), ns);
                break;
            case "postgres":
                var url = new Uri(Env("POSTGRES_URL"));
                var user = url.UserInfo.Split(':', 2);
                var pg = new NpgsqlConnectionStringBuilder
                {
                    Host = url.Host, Port = url.Port < 0 ? 5432 : url.Port,
                    Username = Uri.UnescapeDataString(user[0]),
                    Password = user.Length > 1 ? Uri.UnescapeDataString(user[1]) : null,
                    Database = url.AbsolutePath.TrimStart('/'), MaxPoolSize = 4, SslMode = SslMode.Disable
                };
                store = SqlStateStore.Postgres(() => new NpgsqlConnection(pg.ToString()), ns);
                break;
            case "redis":
                var endpoint = new Uri(Env("REDIS_URL"));
                redis = await ConnectionMultiplexer.ConnectAsync(endpoint.Authority);
                store = new RedisStateStore(redis.GetDatabase(), ns + ":");
                break;
            default: throw new InvalidOperationException("Unknown store");
        }
        return store.TakeIsAtomic;
    }

    public async Task<object?> Execute(JsonObject c)
    {
        var key = (string?)c["key"] ?? "";
        var value = c["value"];
        var ttl = c["ttlMs"] == null ? (TimeSpan?)null : TimeSpan.FromMilliseconds(c["ttlMs"]!.GetValue<int>());
        switch ((string?)c["op"])
        {
            case "journal": return await Journal(c);
            case "transaction": return await Transaction(c);
            case "contract": return await ReadOnly(c);
            case "policy": return Policy(c);
            case "approval": return await Approvals(c);
            case "rate": return await Rate(c);
            case "auth": return await Identity(c);
            case "oauth": return await OAuth(c);
            case "tasks": return await Tasks(c);
            case "markup": return Markup(c);
            case "links": return await Links(c);
            case "traffic": return await Traffic(c);
            case "guides": return Guides(c);
            case "openapi": return await ImportApi(c);
            case "plugin": return await Plugins(c);
            case "routing": return await Routing(c);
            case "governance": return PolicyReview(c);
            case "federation": return await Federated(c);
            case "ucp": return await Shopping(c);
            case "money": return await Amounts(c);
            case "payments": return await PaymentChecks(c);
            case "acp": return await AcpChecks(c);
            case "ap2": return await TestAp2(c);
            case "mpp": return await MppTest(c);
            case "schema": return ValidateSchemas(c);
            case "lifecycle": return await Lifecycle(c);
            case "host": return await HostView(c);
            case "cancel": return await Cancellation(c);
            case "open": return await Open((string)c["store"]!, (string)c["namespace"]!);
            case "race":
                var commands = Enumerable.Range(0, (int)c["count"]!).Select(_ => c["request"]!.DeepClone().AsObject()).ToArray();
                return await Task.WhenAll(commands.Select(cmd => Task.Run(() => Execute(cmd))));
            case "get": return await store.GetAsync(key);
            case "set": await store.SetAsync(key, value, ttl); return null;
            case "delete": await store.DeleteAsync(key); return null;
            case "take": return await store.TakeAsync(key);
            case "incr": return await store.IncrAsync(key, ttl);
            case "add": return await store.AddAsync(key, value, ttl);
            case "compare": return await store.CompareAndSetAsync(key, c["expected"], value, ttl);
            case "list": return await store.ListAsync(key);
            case "clear": await store.ClearAsync(); return null;
            default: throw new InvalidOperationException("Unknown command");
        }
    }
}

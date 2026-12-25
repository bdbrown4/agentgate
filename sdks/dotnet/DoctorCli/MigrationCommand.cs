using System.Text.Json.Nodes;
using AgentGate.Connect;
using Microsoft.Data.Sqlite;
using Npgsql;
using StackExchange.Redis;

internal static class MigrationCommand
{
    private const string Usage = "operations-migrate --store sqlite|redis|postgres --to op|legacy [--file PATH | --url-env NAME | --url URL] [--prefix operations:] [--apply]";

    private static Dictionary<string, string> Parse(string[] args)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        for (var i = 0; i < args.Length; i++)
        {
            var pair = args[i].Split('=', 2);
            var name = pair[0];
            if (name == "--apply" && pair.Length == 1)
            {
                result.Add(name, "true");
                continue;
            }
            if (name is not ("--store" or "--file" or "--to" or "--url" or "--url-env" or "--prefix"))
                throw new ArgumentException();
            var value = pair.Length == 2 ? pair[1] : ++i < args.Length ? args[i] : "";
            if (value.Length == 0 || pair.Length == 1 && value.StartsWith('-')) throw new ArgumentException();
            result.Add(name, value);
        }
        if (result.GetValueOrDefault("--to") is not ("op" or "legacy")) throw new ArgumentException();
        if (result.GetValueOrDefault("--store") == "sqlite")
        {
            if (!result.ContainsKey("--file") || result.ContainsKey("--url") || result.ContainsKey("--url-env"))
                throw new ArgumentException();
            return result;
        }
        if (result.ContainsKey("--file") || result.ContainsKey("--url") == result.ContainsKey("--url-env"))
            throw new ArgumentException();
        if (result.TryGetValue("--url-env", out var env))
            result.Add("--url", Environment.GetEnvironmentVariable(env) ?? throw new ArgumentException());
        return result;
    }

    // Parse the shared CLI URL syntax without leaking credentials into exceptions or logs.
    private static (string? User, string? Password) Credentials(Uri uri)
    {
        var parts = uri.UserInfo.Split(':', 2);
        return (parts[0].Length == 0 ? null : Uri.UnescapeDataString(parts[0]),
                parts.Length == 2 ? Uri.UnescapeDataString(parts[1]) : null);
    }

    private static string PgConnection(Uri uri)
    {
        if (uri.Scheme is not ("postgres" or "postgresql")) throw new ArgumentException();
        var (user, password) = Credentials(uri);
        var pg = new NpgsqlConnectionStringBuilder
        {
            Host = uri.IdnHost, Port = uri.Port < 0 ? 5432 : uri.Port,
            Database = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/')),
            Username = user, Password = password, Pooling = false
        };
        foreach (var query in uri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var pair = query.Split('=', 2);
            if (pair.Length != 2) throw new ArgumentException();
            var value = Uri.UnescapeDataString(pair[1]);
            switch (pair[0])
            {
                case "sslmode":
                    pg.SslMode = value switch
                    {
                        "disable" => SslMode.Disable, "allow" => SslMode.Allow, "prefer" => SslMode.Prefer,
                        "require" => SslMode.Require, "verify-ca" => SslMode.VerifyCA,
                        "verify-full" => SslMode.VerifyFull, _ => throw new ArgumentException()
                    };
                    break;
                case "sslrootcert": pg.RootCertificate = value; break;
                case "application_name": pg.ApplicationName = value; break;
                default: throw new ArgumentException();
            }
        }
        return pg.ToString();
    }

    private static ConfigurationOptions RedisConnection(Uri uri)
    {
        if (uri.Scheme is not ("redis" or "rediss") || uri.Query.Length != 0) throw new ArgumentException();
        var (user, password) = Credentials(uri);
        var db = uri.AbsolutePath.TrimStart('/');
        var opts = new ConfigurationOptions
        {
            Ssl = uri.Scheme == "rediss", User = user, Password = password,
            DefaultDatabase = db.Length == 0 ? 0 : int.Parse(db, System.Globalization.CultureInfo.InvariantCulture)
        };
        opts.EndPoints.Add(uri.IdnHost, uri.Port < 0 ? 6379 : uri.Port);
        return opts;
    }

    private static async Task<JsonObject> Execute(Dictionary<string, string> settings)
    {
        ValueTask<JsonObject> Migrate(IStateStore store) =>
            new OperationJournal(store, settings.GetValueOrDefault("--prefix", "operations:"))
                .MigrateAsync(settings["--to"], settings.ContainsKey("--apply"));
        if (settings["--store"] == "sqlite")
        {
            var path = Path.GetFullPath(settings["--file"]);
            if (!File.Exists(path)) throw new FileNotFoundException();
            var db = new SqliteConnectionStringBuilder { DataSource = path, Pooling = false, Mode = SqliteOpenMode.ReadWrite };
            return await Migrate(SqlStateStore.SQLite(() => new SqliteConnection(db.ToString())));
        }
        var url = new Uri(settings["--url"], UriKind.Absolute);
        if (url.Host.Length == 0 || url.Fragment.Length != 0) throw new ArgumentException();
        switch (settings["--store"])
        {
            case "postgres":
                var connection = PgConnection(url);
                return await Migrate(SqlStateStore.Postgres(() => new NpgsqlConnection(connection)));
            case "redis":
                using (var mux = await ConnectionMultiplexer.ConnectAsync(RedisConnection(url)))
                    return await Migrate(new RedisStateStore(mux.GetDatabase()));
            default: throw new ArgumentException();
        }
    }

    public static async Task<int> Run(string[] args)
    {
        if (args is ["--help"] or ["-h"]) { Console.WriteLine(Usage); return 0; }
        JsonObject result;
        try { result = await Execute(Parse(args)); }
        catch (Exception error)
        {
            // URLs, connection strings and driver exception messages can contain secrets.
            var reason = error switch
            {
                FileNotFoundException => "SQLite journal not found. Provide an existing database with --file.",
                SqliteException db => $"SQLite error {db.SqliteErrorCode}. Check database format, permissions and locks.",
                UnauthorizedAccessException => "Access denied reading or writing the journal.",
                PostgresException db when db.SqlState.Length == 5 && db.SqlState.All(char.IsAsciiLetterOrDigit)
                    => "PostgreSQL rejected a migration operation. SQLSTATE " + db.SqlState + ".",
                NpgsqlException => "PostgreSQL connection or protocol failure.",
                RedisConnectionException => "Unable to connect or authenticate to Redis.",
                RedisException => "Redis rejected a migration operation.",
                TimeoutException => "Timed out accessing the journal.",
                ArgumentException or FormatException or OverflowException => "Invalid options, URL or unset environment variable.",
                _ => "Migration could not finish. Review the journal before retrying."
            };
            Console.Error.WriteLine(Usage);
            Console.Error.WriteLine("operations-migrate: " + reason);
            return 1;
        }
        if (result["malformed"] is JsonArray keys)
            foreach (var key in keys)
                Console.Error.WriteLine($"operations-migrate: skipped malformed journal entry {key!.ToJsonString()}.");
        if (result["blocked"] is JsonArray { Count: > 0 } blocked)
        {
            int Count(string state) => blocked.Count(row => (string?)row?["state"] == state);
            Console.Error.WriteLine("REFUSED: this journal cannot be rolled back to 2.0.1. Nothing was written.");
            Console.Error.WriteLine($"{blocked.Count} payment operation(s) were created by this version " +
                $"({Count("settled")} settled, {Count("unresolved")} unresolved, {Count("in-flight")} in flight, {Count("failed")} failed).");
            Console.Error.WriteLine("A legacy payment could be captured again. Keep the current version and fix forward.");
            return 3;
        }
        bool apply = (bool)result["applied"]!;
        var direction = (string?)result["to"] == "op" ? "2.0.1 -> op:" : "op: -> 2.0.1";
        Console.WriteLine($"{(apply ? "migrated" : "dry run:")} {result["copied"]} record(s) " +
                          $"{(apply ? "" : "would be ")}copied, {result["skipped"]} skipped, direction {direction}");
        if (!apply) Console.WriteLine("nothing written; re-run with --apply once every instance is stopped");
        return 0;
    }
}

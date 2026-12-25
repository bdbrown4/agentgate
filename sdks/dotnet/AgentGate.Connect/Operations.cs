using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

/// <summary>Stable cross-SDK argument identity. This hashes the entire JSON value.</summary>
public static class Arguments
{
    /// <summary>Sort object keys using ordinal UTF-16 order while preserving array order.</summary>
    public static string StableStringify(JsonNode? value) => Doctor.Canonical(value, "data");
    /// <summary>Lowercase SHA-256 digest of stable UTF-8 JSON.</summary>
    public static string HashArguments(JsonNode? value) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(StableStringify(value))));
}

/// <summary>An existing operation belongs to a different tool, input or principal.</summary>
public sealed class OperationConflictException(string id) : InvalidOperationException($"Operation {id} conflicts with an existing operation");
/// <summary>This transition is no longer available.</summary>
public sealed class OperationTransitionException(string id, string from, string to)
    : InvalidOperationException($"Operation {id} cannot go from {from} to {to}");
/// <summary>The caller does not own the operation.</summary>
public sealed class OperationOwnershipException(string id) : UnauthorizedAccessException($"Operation {id} belongs to another principal");

/// <summary>Single-winner journal. Supply the principal on all user-initiated reads, retries and cancellations.
/// The overloads without a caller are for trusted application code.</summary>
public sealed class OperationJournal(IStateStore store, string prefix = "operations:",
    string adminScope = "operations:admin", TimeProvider? clock = null)
{
    /// <summary>Reserved tool label on legacy records that must never run after a downgrade.</summary>
    public const string DowngradeFence = "agentgate:downgrade-fence";
    private string Key(string id) => prefix + "op:" + id;
    private string Stamp() => (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", System.Globalization.CultureInfo.InvariantCulture);
    private bool May(JsonObject row, Principal? caller) =>
        caller == null || caller.Id == (string?)row["principalId"] || caller.Scopes.Contains(adminScope);

    private async ValueTask<JsonObject?> Read(string id, CancellationToken token)
    {
        if (await store.GetAsync(Key(id), token) is { } current) return current.AsObject();
        if (await store.GetAsync(prefix + id, token) is not JsonObject row ||
            (string?)row["id"] != id || row["status"]?.GetValueKind() != System.Text.Json.JsonValueKind.String)
            return null;
        if (await store.AddAsync(Key(id), row, token: token)) return row;
        return (await store.GetAsync(Key(id), token))?.AsObject();
    }

    /// <summary>Reserve an old payment key unless a legacy operation already owns it.</summary>
    public async ValueTask FenceLegacyIdAsync(string id, CancellationToken token = default)
    {
        var now = Stamp();
        await store.AddAsync(prefix + id, new JsonObject
        {
            ["id"] = DowngradeFence, ["tool"] = DowngradeFence, ["principalId"] = DowngradeFence,
            ["argsHash"] = DowngradeFence, ["status"] = "failed", ["attempt"] = 0, ["upstreamIdempotent"] = false,
            ["createdAt"] = now, ["updatedAt"] = now,
            ["error"] = "Reserved by a newer AgentGate: this operation exists in a form 2.0.1 cannot read. Do not run it again on 2.0.1."
        }, token: token);
    }

    /// <summary>Missing and unauthorized operations both return null.</summary>
    public async ValueTask<JsonObject?> GetAsync(string id, Principal? caller = null, CancellationToken token = default)
    {
        var row = await Read(id, token);
        return row != null && May(row, caller) ? row : null;
    }

    /// <summary>Read a caller-visible state.</summary>
    public async ValueTask<string?> StatusAsync(string id, Principal? caller = null, CancellationToken token = default) =>
        (string?)(await GetAsync(id, caller, token))?["status"];

    /// <summary>Atomically claim an effect or return the existing record for matching inputs.</summary>
    public async ValueTask<(JsonObject Record, bool Created)> BeginAsync(string tool, JsonNode? args, Principal principal,
        string? id = null, bool upstreamIdempotent = false, CancellationToken token = default)
    {
        id ??= Guid.NewGuid().ToString();
        var hash = Arguments.HashArguments(args);
        for (var i = 0; i < 5; i++)
        {
            var row = await Read(id, token);
            if (row != null)
            {
                if ((string?)row["tool"] != tool || (string?)row["principalId"] != principal.Id || (string?)row["argsHash"] != hash)
                    throw new OperationConflictException(id);
                return (row, false);
            }
            var at = Stamp();
            row = new JsonObject
            {
                ["id"] = id, ["tool"] = tool, ["principalId"] = principal.Id, ["argsHash"] = hash,
                ["status"] = "pending", ["attempt"] = 1, ["upstreamIdempotent"] = upstreamIdempotent,
                ["createdAt"] = at, ["updatedAt"] = at
            };
            if (await store.AddAsync(Key(id), row, token: token)) return (row, true);
        }
        throw new OperationConflictException(id);
    }

    private async ValueTask<JsonObject> Change(string id, string[] from, string target, CancellationToken token,
        Principal? caller = null, Action<JsonObject>? patch = null)
    {
        for (var i = 0; i < 5; i++)
        {
            var row = await Read(id, token) ?? throw new KeyNotFoundException(id);
            if (!May(row, caller)) throw new OperationOwnershipException(id);
            var status = (string)row["status"]!;
            if (!from.Contains(status)) throw new OperationTransitionException(id, status, target);
            var next = row.DeepClone().AsObject();
            next["status"] = target;
            next["updatedAt"] = Stamp();
            if (target == "succeeded" && status == "cancelled") next["lateOutcome"] = true;
            patch?.Invoke(next);
            if (await store.CompareAndSetAsync(Key(id), row, next, token: token)) return next;
        }
        throw new OperationTransitionException(id, "concurrent writes", target);
    }

    /// <summary>Claim a pending record before doing work.</summary>
    public ValueTask<JsonObject> StartAsync(string id, CancellationToken token = default) =>
        Change(id, ["pending"], "running", token);

    internal ValueTask<bool> InterruptPaymentAsync(JsonObject claim, bool dispatched)
    {
        if ((string?)claim["status"] != "running") return ValueTask.FromResult(false);
        // Compare the actual claim, including its attempt, without depending
        // on the HTTP request's cancellation token for durable cleanup.
        var next = claim.DeepClone().AsObject();
        next["status"] = dispatched ? "unknown" : "pending";
        next["updatedAt"] = Stamp();
        if (dispatched) next["error"] = "Interrupted while recording the provider outcome";
        return store.CompareAndSetAsync(Key((string)claim["id"]!), claim, next);
    }

    /// <summary>Record a known effect. A success after cancellation is marked late.</summary>
    public ValueTask<JsonObject> SucceedAsync(string id, string? resultRef = null, CancellationToken token = default) =>
        Change(id, ["pending", "running", "cancelled"], "succeeded", token,
            patch: row => { if (!string.IsNullOrEmpty(resultRef)) row["resultRef"] = resultRef; });

    /// <summary>Record a known failure.</summary>
    public ValueTask<JsonObject> FailAsync(string id, string error, CancellationToken token = default) =>
        Change(id, ["pending", "running"], "failed", token, patch: row => row["error"] = error);

    /// <summary>Record an uncertain result until the provider confirms it.</summary>
    public ValueTask<JsonObject> MarkUnknownAsync(string id, string? detail = null, CancellationToken token = default) =>
        Change(id, ["pending", "running"], "unknown", token,
            patch: row => { if (!string.IsNullOrEmpty(detail)) row["error"] = detail; });

    /// <summary>Cancel locally. In-flight effects can still succeed upstream.</summary>
    public ValueTask<JsonObject> CancelAsync(string id, Principal? caller = null, CancellationToken token = default) =>
        Change(id, ["pending", "running"], "cancelled", token, caller);

    /// <summary>Finish an uncertain operation using evidence from the upstream.</summary>
    public ValueTask<JsonObject> ReconcileAsync(string id, string status, string? resultRef = null,
        string? note = null, CancellationToken token = default)
    {
        if (status is not ("succeeded" or "failed")) throw new ArgumentException("Invalid outcome", nameof(status));
        return Change(id, ["unknown"], "reconciled", token, patch: row =>
        {
            row["reconciledAs"] = status;
            if (!string.IsNullOrEmpty(resultRef)) row["resultRef"] = resultRef;
            if (!string.IsNullOrEmpty(note)) row["error"] = note;
        });
    }

    /// <summary>Explicitly restart a failed operation. Force can permit a second upstream effect.</summary>
    public async ValueTask<(bool Allowed, JsonObject Record, string Reason)> RetryAsync(string id,
        Principal? caller = null, bool force = false, CancellationToken token = default)
    {
        var row = await Read(id, token) ?? throw new KeyNotFoundException(id);
        if (!May(row, caller)) throw new OperationOwnershipException(id);
        var status = (string)row["status"]!;
        var reason = status switch
        {
            "pending" or "running" => "already in flight",
            "succeeded" => "already succeeded",
            "unknown" when (bool?)row["upstreamIdempotent"] != true && !force =>
                "outcome unknown; reconcile before retrying (or force if you accept the risk)",
            "cancelled" when !force => "cancelled; use force to restart it",
            "reconciled" when (string?)row["reconciledAs"] == "succeeded" => "reconciled as succeeded",
            _ => null
        };
        if (reason != null) return (false, row, reason);
        var restart = status is "unknown" or "cancelled";
        var changed = await Change(id, [status], "pending", token, caller, next =>
        {
            next["attempt"] = checked((int)next["attempt"]! + 1);
            if (restart) next["restartedFrom"] = status;
        });
        reason = $"attempt {changed["attempt"]}";
        if (restart) reason += $"; restarted after {status} - the earlier attempt may already have taken effect upstream";
        return (true, changed, reason);
    }

    /// <summary>Offline legacy migration. Dry run unless apply is true. Stop all writers first.</summary>
    public async ValueTask<JsonObject> MigrateAsync(string to, bool apply = false, CancellationToken token = default)
    {
        if (to is not ("op" or "legacy")) throw new ArgumentException("Invalid direction", nameof(to));
        var (source, destination) = to == "op" ? (prefix, Key("")) : (Key(""), prefix);
        var blocked = new JsonArray();
        var rows = new List<JsonObject>();
        int skipped = 0, copied = 0;
        foreach (var key in await store.ListAsync(source, token))
        {
            if (to == "op" && (key.StartsWith(destination, StringComparison.Ordinal) ||
                               key.StartsWith(prefix + "lock:", StringComparison.Ordinal))) continue;
            var id = key[source.Length..];
            if (await store.GetAsync(key, token) is not JsonObject row || (string?)row["id"] != id ||
                (string?)row["status"] is not { } status)
            {
                skipped++;
                continue;
            }
            rows.Add(row);
            if (to != "legacy" || !id.StartsWith("pay2:", StringComparison.Ordinal)) continue;
            var state = (status == "reconciled" ? (string?)row["reconciledAs"] : status) switch
            {
                "pending" or "running" => "in-flight",
                "succeeded" => "settled",
                "unknown" or null => "unresolved",
                _ => "failed"
            };
            blocked.Add(new JsonObject { ["key"] = key, ["id"] = id, ["status"] = status, ["state"] = state });
        }
        if (blocked.Count != 0) return new JsonObject
        {
            ["to"] = to, ["applied"] = false, ["copied"] = 0, ["skipped"] = 0, ["blocked"] = blocked
        };
        foreach (var row in rows)
        {
            var id = (string)row["id"]!;
            var old = await store.GetAsync(destination + id, token);
            if (old != null && (old is not JsonObject prior || (string?)prior["tool"] == DowngradeFence ||
                string.CompareOrdinal((string?)row["updatedAt"], (string?)prior["updatedAt"]) <= 0))
            {
                skipped++;
                continue;
            }
            if (to == "legacy" && id.StartsWith("pay:", StringComparison.Ordinal) &&
                (string?)row["status"] == "reconciled" && (string?)row["reconciledAs"] == "failed")
            {
                row["status"] = "failed";
                row["error"] ??= "reconciled as failed at the provider";
            }
            if (apply) await store.SetAsync(destination + id, row, token: token);
            copied++;
        }
        return new JsonObject { ["to"] = to, ["applied"] = apply, ["blocked"] = blocked, ["copied"] = copied, ["skipped"] = skipped };
    }
}

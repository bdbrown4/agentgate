using System.Diagnostics;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

public sealed partial class Mpp
{
    /// <summary>Find a durable delivery record by challenge ID.</summary>
    public async ValueTask<JsonObject?> OutcomeAsync(string id, CancellationToken token = default) =>
        (await store.GetAsync("mpp:outcome:" + id, token))?.AsObject();

    private async ValueTask<JsonObject?> BeginAsync(JsonObject c, JsonObject receipt, CancellationToken token)
    {
        var id = S(c["id"]);
        string owner = Guid.NewGuid().ToString();
        var marker = new JsonObject { ["token"] = owner, ["at"] = Now };
        var row = new JsonObject { ["status"] = "pending", ["delivered"] = new JsonObject(), ["receipt"] = receipt.DeepClone(), ["claim"] = marker.DeepClone() };
        var won = false;
        await RetryStoreAsync(async () =>
        {
            won = await store.AddAsync("mpp:outcome:" + id, row, Retention, token);
            if (!won) won = S((await OutcomeAsync(id, token))?["claim"]?["token"]) == owner;
        });
        if (!won) return null;
        try { await store.AddAsync("mpp:claim:" + id, marker, Retention, token); }
        catch (Exception e) when (e is not OperationCanceledException) {/* The durable row includes the initial lease. */}
        return new() { ["challenge"] = c.DeepClone(), ["receipt"] = receipt.DeepClone(), ["claim"] = owner };
    }

    private async ValueTask<JsonObject> RecoverAsync(JsonObject c, string proof, CancellationToken token)
    {
        string id = S(c["id"]);
        var presented = await store.GetAsync("mpp:payload:" + id, token);
        Check(presented != null, "in_progress");
        Check(Same(S(presented), proof), "verification_failed");
        var row = await OutcomeAsync(id, token);
        if (row == null && await store.GetAsync("mpp:accepted:" + id, token) is JsonObject receipt)
        {
            try
            {
                if (await BeginAsync(c, receipt, token) is JsonObject v) { v["recovered"] = true; return v; }
                row = await OutcomeAsync(id, token);
            }
            catch (Exception) { throw new MppException("in_progress", receipt); }
        }
        if (row is null) throw new MppException("in_progress");
        var saved = row["receipt"]!.DeepClone().AsObject();
        var status = S(row["status"]);
        if (status == "refund-review") throw new MppException("verification_failed", saved);
        var result = new JsonObject { ["challenge"] = c.DeepClone(), ["receipt"] = saved, ["recovered"] = true };
        if (status is "" or "delivered") return result;
        string? next;
        try { next = await TakeClaimAsync(id, row, token); }
        catch (Exception) { throw new MppException("in_progress", saved); }
        result["claim"] = next ?? throw new MppException("in_progress", saved);
        return result;
    }

    private ValueTask<bool> MarkAsync(string key, JsonNode? prior, JsonObject next, CancellationToken token) =>
        prior == null ? store.AddAsync(key, next, Retention, token) : store.CompareAndSetAsync(key, prior, next, Retention, token);

    private async ValueTask<string?> TakeClaimAsync(string id, JsonObject row, CancellationToken token)
    {
        string key = "mpp:claim:" + id;
        var held = await store.GetAsync(key, token);
        var prior = row["claim"];
        var at = Math.Max((long?)held?["at"] ?? 0, (long?)prior?["at"] ?? (long?)row["at"] ?? 0);
        if (Now - at < Lease.TotalMilliseconds && (S(row["status"]) == "pending" || held != null && S(held["token"]) != S(prior?["token"]))) return null;
        // Win the marker before the durable record. A heartbeat makes a stale read lose.
        var owner = Guid.NewGuid().ToString();
        var mine = new JsonObject { ["token"] = owner, ["at"] = Now };
        if (!await MarkAsync(key, held, mine, token)) return null;
        var next = new JsonObject
        {
            ["status"] = "pending",
            ["receipt"] = row["receipt"]!.DeepClone(),
            ["claim"] = mine.DeepClone(),
            ["delivered"] = new JsonObject()
        };
        try
        {
            if (await store.CompareAndSetAsync("mpp:outcome:" + id, row, next, Retention, token)) return owner;
        }
        catch (Exception)
        {
            // A lost acknowledgment may be a successful transfer.
            if (S((await OutcomeAsync(id, token))?["claim"]?["token"]) == owner) return owner;
        }
        var previous = held ?? prior ?? new JsonObject { ["token"] = "", ["at"] = 0L };
        await store.CompareAndSetAsync(key, mine, previous, Retention, token);
        return null;
    }

    private static bool Owns(JsonObject v, JsonObject? row) => S(v["claim"]).Length > 0 && S(row?["status"]) == "pending" && S(row?["claim"]?["token"]) == S(v["claim"]);

    /// <summary>Extend a pending delivery lease without racing a concurrent completion.</summary>
    public async ValueTask<bool> RenewAsync(JsonObject v, CancellationToken token = default)
    {
        string id = S(v["challenge"]?["id"]), key = "mpp:claim:" + id;
        var row = await OutcomeAsync(id, token);
        if (!Owns(v, row)) return false;
        var held = await store.GetAsync(key, token);
        string claim = S(v["claim"]);
        if (held != null && S(held["token"]) != claim) return false;
        if (!await MarkAsync(key, held, new JsonObject { ["token"] = claim, ["at"] = Now }, token)) return false;
        // Preserve proof binding and replay evidence throughout a slow delivery.
        // A concurrent completion/takeover always wins over this TTL-only update.
        if (!await store.CompareAndSetAsync("mpp:outcome:" + id, row, row, Retention, token)) return false;
        foreach (var part in new[] { "used", "payload", "accepted" })
        {
            var stateKey = "mpp:" + part + ":" + id;
            var record = await store.GetAsync(stateKey, token);
            if (record != null) await store.CompareAndSetAsync(stateKey, record, record, Retention, token);
        }
        return true;
    }

    private async ValueTask<bool> FinishAsync(JsonObject v, string status, JsonObject data, CancellationToken token)
    {
        string id = S(v["challenge"]?["id"]);
        var timer = Stopwatch.StartNew();
        double deadline = Math.Max(Lease.TotalMilliseconds, 1000);
        while (true)
        {
            try
            {
                var row = await OutcomeAsync(id, token);
                if (row is null || !Owns(v, row)) return false;
                var next = new JsonObject { ["status"] = status, ["receipt"] = row["receipt"]!.DeepClone(), ["delivered"] = data.DeepClone() };
                if (status != "delivered") { next["error"] = "delivery_failed"; next["claim"] = row["claim"]!.DeepClone(); }
                if (await store.CompareAndSetAsync("mpp:outcome:" + id, row, next, Retention, token)) return true;
            }
            catch (Exception e) when (e is not OperationCanceledException && timer.Elapsed.TotalMilliseconds < deadline) { }
            if (timer.Elapsed.TotalMilliseconds >= deadline) return false;
            await Task.Delay(10, token);
        }
    }

    /// <summary>Finish only while the caller still owns this delivery attempt.</summary>
    public ValueTask<bool> RecordAsync(JsonObject verification, JsonObject delivered, CancellationToken token = default) =>
        FinishAsync(verification, "delivered", delivered, token);

    /// <summary>Mark the attempt failed or park the payment for refund-review.</summary>
    public ValueTask<bool> FailAsync(JsonObject verification, string state = "failed", CancellationToken token = default) =>
        state is "failed" or "refund-review" ? FinishAsync(verification, state, new(), token) : throw new ArgumentException("Invalid failure state");
}

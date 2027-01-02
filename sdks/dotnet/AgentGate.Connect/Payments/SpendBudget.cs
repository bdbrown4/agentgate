using System.Globalization;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

/// <summary>No valid hold could be created under the configured limits.</summary>
public sealed class BudgetExceededException(string reason) : InvalidOperationException(reason);
/// <summary>Atomic state-backed holds with configurable windows and exact currency binding.</summary>
public sealed class SpendBudget
{
    private readonly IStateStore store;
    private readonly Dictionary<string, SpendLimit> limits;
    private readonly string prefix;
    private readonly bool allowOther;
    private readonly TimeProvider clock;
    /// <summary>Use a dedicated store prefix per policy. Unconfigured assets are refused when limits exist.</summary>
    public SpendBudget(IStateStore store, IEnumerable<SpendLimit> limits, string prefix = "payments:budget:",
        bool allowUnconfiguredCurrencies = false, TimeProvider? clock = null)
    {
        this.store = store;
        this.prefix = prefix;
        this.clock = clock ?? TimeProvider.System;
        this.limits = new(StringComparer.Ordinal);
        allowOther = allowUnconfiguredCurrencies;
        ArgumentNullException.ThrowIfNull(limits);
        foreach (var limit in limits)
        {
            ArgumentNullException.ThrowIfNull(limit);
            limit.Validate();
            if (!this.limits.TryAdd(limit.Currency, limit))
                throw new ArgumentException("Duplicate spend limit currency.", nameof(limits));
        }
    }
    private SpendLimit? Limit(string code)
    {
        if (limits.TryGetValue(code, out var limit)) return limit;
        if (limits.Count > 0 && !allowOther)
            throw new BudgetExceededException($"No budget is configured for {code}; add a limit or set allowUnconfiguredCurrencies");
        return null;
    }
    private string Key(string id) => prefix + "reservation:" + id;
    private string IndexKey(string code) => prefix + "live:" + code;
    internal static string Stamp(DateTimeOffset d) => d.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
    private static readonly TimeSpan LeaseTtl = TimeSpan.FromSeconds(10);

    private async ValueTask<JsonArray> ExistingIds(CancellationToken token)
    {
        var head = Key("");
        var ids = new JsonArray();
        foreach (var path in await store.ListAsync(head, token))
            if (!path.EndsWith(":lock", StringComparison.Ordinal)) ids.Add(path[head.Length..]);
        return ids;
    }

    private async ValueTask<JsonArray> Index(string currency, string? id, CancellationToken token)
    {
        var key = IndexKey(currency);
        var deadline = Environment.TickCount64 + 5000;
        do
        {
            var prior = (JsonArray?)await store.GetAsync(key, token);
            if (prior != null && (id == null || prior.Any(x => (string?)x == id))) return prior;
            var ids = prior?.DeepClone().AsArray() ?? await ExistingIds(token);
            if (id != null && !ids.Any(x => (string?)x == id)) ids.Add(id);
            if (prior == null ? await store.AddAsync(key, ids, token: token)
                : await store.CompareAndSetAsync(key, prior, ids, token: token)) return ids;
            await Task.Delay(Random.Shared.Next(2, 15), token);
        } while (Environment.TickCount64 < deadline);
        throw new PaymentBusyException();
    }

    private static bool Contributes(JsonNode? row, string currency, string start)
    {
        if (row == null || (string?)row["state"] == "released" ||
            (string?)row["amount"]?["format"]?["code"] != currency) return false;
        return (string?)row["state"] != "settled" || (string?)row["settledAt"] is not string at ||
            string.CompareOrdinal(at, start) >= 0;
    }

    // A missing or released hold may be re-created by an interrupted payment.
    // Recheck under its lease before deleting the ID, otherwise an old sweep
    // could silently remove an active reservation from the currency index.
    private async ValueTask Prune(string currency, string start, JsonArray ids, List<string> stale,
        CancellationToken token)
    {
        var leases = new List<PaymentLease>();
        var remove = new HashSet<string>(StringComparer.Ordinal);
        try
        {
            foreach (var id in stale.Take(16))
            {
                var lease = await PaymentLease.AcquireAsync(store, Key(id) + ":lock", LeaseTtl, token);
                if (lease == null) continue;
                leases.Add(lease);
                if (!Contributes(await store.GetAsync(Key(id), token), currency, start)) remove.Add(id);
            }
            if (remove.Count == 0) return;
            var keep = AgentGateway.Strings(ids.Select(x => (string)x!).Where(id => !remove.Contains(id)));
            foreach (var lease in leases) await lease.EnsureAsync(token);
            await store.CompareAndSetAsync(IndexKey(currency), ids, keep, token: token);
        }
        finally
        {
            foreach (var lease in leases) await lease.DisposeAsync();
        }
    }

    private async ValueTask<(long Total, string? Last)> Live(string currency, CancellationToken token)
    {
        var limit = Limit(currency);
        long span = limit?.WindowSeconds ?? 86400;
        var start = Stamp(DateTimeOffset.FromUnixTimeSeconds(clock.GetUtcNow().ToUnixTimeSeconds() / span * span));
        // Per-operation-only limits keep no unbounded live-index document.
        var indexed = limit?.PerWindow != null;
        var ids = indexed ? await Index(currency, null, token) : await ExistingIds(token);
        var stale = new List<string>();
        long total = 0;
        string? last = null, order = null;
        foreach (var chunk in ids.Select(x => (string)x!).Distinct(StringComparer.Ordinal).Chunk(256))
        {
            var keys = Array.ConvertAll(chunk, Key);
            var rows = store is IBatchStateStore batch
                ? await batch.GetManyAsync(keys, token)
                : await Task.WhenAll(keys.Select(k => store.GetAsync(k, token).AsTask()));
            if (rows.Length != chunk.Length) throw new InvalidDataException("Incomplete reservation lookup.");
            for (int i = 0; i < chunk.Length; i++)
            {
                var id = chunk[i];
                var row = rows[i];
                if (!Contributes(row, currency, start)) { stale.Add(id); continue; }
                total = checked(total + Money.Read(row!["amount"]).Minor);
                var pos = (string?)row["createdAt"] + ":" + id;
                if (string.CompareOrdinal(pos, order) > 0) { order = pos; last = id; }
            }
        }
        if (indexed && stale.Count > 0) await Prune(currency, start, ids, stale, token);
        return (total, last);
    }

    private static bool MatchesTerms(JsonObject row, string id, string principalId, string operationId, Money amount) =>
        (string?)row["id"] == id && (string?)row["principalId"] == principalId &&
        (string?)row["operationId"] == operationId && Money.Read(row["amount"]) == amount;

    private static void VerifyTerms(JsonObject row, string id, string principalId, string operationId, Money amount)
    {
        if (!MatchesTerms(row, id, principalId, operationId, amount))
            throw new BudgetExceededException($"Reservation {id} already exists with different terms");
    }

    private static JsonObject Record(string id, string principalId, string operationId, Money amount,
        DateTimeOffset now, int ttlSeconds) => new()
        {
            ["id"] = id,
            ["principalId"] = principalId,
            ["operationId"] = operationId,
            ["amount"] = amount.ToJson(),
            ["state"] = "held",
            ["createdAt"] = Stamp(now),
            ["expiresAt"] = Stamp(now.AddSeconds(ttlSeconds))
        };

    /// <summary>Book a hold exactly once. Release it on definitive failure or settle on success.</summary>
    public async ValueTask<JsonObject> ReserveAsync(string id, string principalId, string operationId, Money amount,
        int ttlSeconds = 900, CancellationToken token = default)
    {
        if (amount.Minor <= 0 || id.Length == 0 || principalId.Length == 0 || operationId.Length == 0 || ttlSeconds < 1)
            throw new ArgumentException("Invalid reservation");
        var code = amount.Format.Code;
        var limit = Limit(code);
        if (limit != null && limit.Decimals != amount.Format.Decimals)
            throw new BudgetExceededException($"Budget for {code} is configured with {limit.Decimals} decimals, amount has {amount.Format.Decimals}");
        if (limit?.PerOperation is long maximum && amount.Minor > maximum)
            throw new BudgetExceededException($"Amount {amount} exceeds the per-operation cap {new Money(maximum, amount.Format)}");
        var key = Key(id);
        await using var lease = await PaymentLease.AcquireAsync(store, key + ":lock", LeaseTtl, token)
            ?? throw new PaymentBusyException();
        var previous = (JsonObject?)await store.GetAsync(key, token);
        if (previous != null) VerifyTerms(previous, id, principalId, operationId, amount);
        var state = (string?)previous?["state"];
        var now = clock.GetUtcNow();
        var record = previous;
        if (previous == null || state == "released" || state == "held" &&
            string.CompareOrdinal((string?)previous["expiresAt"], Stamp(now)) <= 0)
        {
            record = Record(id, principalId, operationId, amount, now, ttlSeconds);
            var ttl = TimeSpan.FromSeconds(ttlSeconds + 60L);
            await lease.EnsureAsync(token);
            if (!(previous == null ? await store.AddAsync(key, record, ttl, token)
                : await store.CompareAndSetAsync(key, previous, record, ttl, token))) throw new PaymentBusyException();
        }
        else if (state is not ("settled" or "held")) throw new InvalidDataException("Invalid reservation state.");

        if (limit?.PerWindow is long cap)
        {
            await Index(code, id, token);
            if (state != "settled")
            {
                // Recheck an interrupted hold as carefully as a new one. A
                // storage fault between writing and indexing cannot grant it.
                for (int i = 0; ; i++)
                {
                    var (total, last) = await Live(code, token);
                    if (total <= cap) break;
                    if (last != id || i == 2)
                    {
                        await lease.EnsureAsync(token);
                        var released = record!.DeepClone().AsObject();
                        released["state"] = "released";
                        if (!await store.CompareAndSetAsync(key, record, released, token: token))
                            throw new PaymentBusyException();
                        var held = total <= Money.MaxMinor ? new Money(total, amount.Format).ToString() : "multiple reservations";
                        throw new BudgetExceededException($"Window cap {new Money(cap, amount.Format)} would be exceeded ({held} held)");
                    }
                    await Task.Delay(10, token);
                }
            }
        }
        await lease.EnsureAsync(token);
        if (!JsonNode.DeepEquals(record, await store.GetAsync(key, token))) throw new PaymentBusyException();
        return record!;
    }

    /// <summary>Include unsettled holds from older windows.</summary>
    public async ValueTask<long> WindowTotalAsync(string currency, CancellationToken token = default) => (await Live(currency, token)).Total;
    /// <summary>Available spend in the current window or null if uncapped.</summary>
    public async ValueTask<Money?> RemainingAsync(string currency, CancellationToken token = default)
    {
        var l = Limit(currency);
        if (l?.PerWindow is not long cap) return null;
        return new Money(Math.Max(0, cap - await WindowTotalAsync(currency, token)), new MoneyFormat(currency, l.Decimals));
    }
    private TimeSpan SettlementTtl(string code, DateTimeOffset now)
    {
        var span = Limit(code)?.WindowSeconds ?? 86400;
        return TimeSpan.FromSeconds(span - now.ToUnixTimeSeconds() % span + 60);
    }

    // A provider can confirm a charge after the provisional hold expired.
    // Restore the exact recorded terms in the current window before publishing
    // success. Never let today's cap reject spending that already happened.
    internal async ValueTask ConfirmAsync(string id, string principalId, string operationId, Money total,
        CancellationToken token = default)
    {
        var key = Key(id);
        await using var lease = await PaymentLease.AcquireAsync(store, key + ":lock", LeaseTtl, token)
            ?? throw new PaymentBusyException();
        var now = clock.GetUtcNow();
        var row = (JsonObject?)await store.GetAsync(key, token);
        if (row != null) VerifyTerms(row, id, principalId, operationId, total);
        var code = total.Format.Code;
        if ((string?)row?["state"] != "settled")
        {
            var next = row?.DeepClone().AsObject() ?? Record(id, principalId, operationId, total, now, 900);
            next["state"] = "settled";
            next["settledAt"] = Stamp(now);
            var ttl = SettlementTtl(code, now);
            await lease.EnsureAsync(token);
            if (!(row == null ? await store.AddAsync(key, next, ttl, token)
                : await store.CompareAndSetAsync(key, row, next, ttl, token))) throw new PaymentBusyException();
        }
        if (Limit(code)?.PerWindow != null) await Index(code, id, token);
        await lease.EnsureAsync(token);
    }

    /// <summary>Close a held reservation using a provider-confirmed outcome.</summary>
    public async ValueTask<JsonObject> ReconcileAsync(string id, string outcome, CancellationToken token = default) =>
        await TryReconcileAsync(id, outcome, token) ??
        throw new InvalidOperationException("Reservation is missing or already closed");

    // No active hold is a normal outcome during recovery. Store failures and
    // competing updates still propagate to the owner of the payment.
    internal async ValueTask<JsonObject?> TryReconcileAsync(string id, string outcome, CancellationToken token,
        (string PrincipalId, string OperationId, Money Amount)? expected = null)
    {
        if (outcome is not ("settled" or "released")) throw new ArgumentException("Unknown outcome");
        for (int i = 0; i < 5; i++)
        {
            var key = Key(id);
            if (await store.GetAsync(key, token) is not JsonObject current || (string?)current["state"] != "held")
                return null;
            if (expected is { } terms && !MatchesTerms(current, id, terms.PrincipalId, terms.OperationId, terms.Amount))
                return null;
            var next = current.DeepClone().AsObject();
            next["state"] = outcome;
            TimeSpan? ttl = null;
            if (outcome == "settled")
            {
                var now = clock.GetUtcNow();
                next["settledAt"] = Stamp(now);
                ttl = SettlementTtl(Money.Read(next["amount"]).Format.Code, now);
            }
            if (await store.CompareAndSetAsync(key, current, next, ttl, token)) return next;
        }
        throw new InvalidOperationException("Reservation changed concurrently");
    }
    /// <summary>Keep the amount in spend until the currency window rolls over.</summary>
    public ValueTask<JsonObject> SettleAsync(string id, CancellationToken token = default) => ReconcileAsync(id, "settled", token);
    /// <summary>Release a hold without recording spend.</summary>
    public ValueTask<JsonObject> ReleaseAsync(string id, CancellationToken token = default) => ReconcileAsync(id, "released", token);
    /// <summary>Add matching currencies without conversion.</summary>
    public static Money? Total(IEnumerable<Money> amounts) => amounts.Aggregate<Money, Money?>(null, (total, value) => total == null ? value : total + value);
}

using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

/// <summary>Merchant-owned scope, effect, subject and SHA-256 digest of the approved terms.</summary>
public sealed record TransactionIntent(string Merchant, string PurchaseId, string Effect, string Subject, string TermsHash);

/// <summary>Stable provider key and original dispatch adapter.</summary>
public sealed record TransactionContext(string Key, string Route);

/// <summary>Use a non-secret reference on success. Failures and cancellations must be definitive.</summary>
public sealed record TransactionResolution(string Status, string Reference = "");

/// <summary>One durable row, shared across protocols and SDKs.</summary>
public sealed record TransactionRecord(string Key, string Binding, string Route, string Status, string Reference)
{
    internal bool Pending => Status is "running" or "unknown";
    internal JsonObject Encode() => new()
    {
        ["key"] = Key,
        ["binding"] = Binding,
        ["route"] = Route,
        ["status"] = Status,
        ["reference"] = Reference
    };
}

/// <summary>A stable, non-sensitive failure code.</summary>
public sealed class TransactionException(string code) : Exception("Transaction " + code)
{
    /// <summary>invalid, forbidden, conflict, missing, store or inconsistent.</summary>
    public string Code { get; } = code;
}

/// <summary>Authorize the authenticated request and exact terms on every call, including recovery.</summary>
public delegate ValueTask<bool> TransactionAuthorization(CancellationToken token);

/// <summary>Dispatch or read a provider operation using its stable context.</summary>
public delegate ValueTask<TransactionResolution> TransactionAction(TransactionContext context, CancellationToken token);

/// <summary>Atomic admission and explicit recovery. Keep the backing store durable and free of eviction.</summary>
public sealed class TransactionJournal(IStateStore store)
{
    static bool Opaque(string? v) => v is { Length: >= 1 and <= 256 } && v.All(c => c is >= '!' and <= '~');
    static bool Label(string? v) => v is { Length: >= 1 and <= 64 } &&
        v.All(c => char.IsAsciiLetterOrDigit(c) || "._:/-".Contains(c));
    static bool Hash(string? v) => v is { Length: 64 } && v.All(char.IsAsciiHexDigitLower);
    static string Digest(params string[] fields) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.ASCII.GetBytes(string.Join('\n', fields))));
    static bool Terminal(string? status, string? reference) =>
        status == "succeeded" ? Opaque(reference) : status is "failed" or "cancelled" && reference == "";

    /// <summary>Build a proposed row. Host databases must authorize and atomically insert only if absent.</summary>
    public static TransactionRecord Claim(TransactionIntent intent, string route)
    {
        if (intent is null || !Opaque(intent.Merchant) || !Opaque(intent.PurchaseId) || !Opaque(intent.Subject) ||
            !Label(intent.Effect) || !Hash(intent.TermsHash) || !Label(route)) throw new TransactionException("invalid");
        var key = "agt1_" + Digest("agentgate/transaction/v1", intent.Merchant, intent.PurchaseId, intent.Effect);
        var binding = Digest("agentgate/binding/v1", key, intent.Subject, intent.TermsHash);
        return new(key, binding, route, "running", "");
    }

    static async ValueTask Permit(TransactionAuthorization authorize, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        try { if (await authorize(token)) return; }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        catch (Exception) { }
        throw new TransactionException("forbidden");
    }

    static async ValueTask<T> Stored<T>(Func<ValueTask<T>> operation, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        try { return await operation(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        catch (Exception) { throw new TransactionException("store"); }
    }

    async ValueTask<TransactionRecord> Read(TransactionRecord claim, CancellationToken token)
    {
        var value = await Stored(() => store.GetAsync("transactions:v1:" + claim.Key, token), token);
        if (value == null) throw new TransactionException("missing");
        string Field(string name) => value is JsonObject obj && obj.Count == 5 &&
            obj[name] is JsonValue v && v.TryGetValue<string>(out var field) && field != null
            ? field : throw new TransactionException("store");
        var row = new TransactionRecord(Field("key"), Field("binding"), Field("route"), Field("status"), Field("reference"));
        if (row.Key != claim.Key || !Label(row.Route) || !Hash(row.Binding) ||
            !(row.Pending && row.Reference == "" || Terminal(row.Status, row.Reference))) throw new TransactionException("store");
        if (row.Binding != claim.Binding) throw new TransactionException("conflict");
        return row;
    }

    static async ValueTask<TransactionRecord> Resolve(TransactionAction action, TransactionRecord row, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        try
        {
            var outcome = await action(new(row.Key, row.Route), token);
            if (Terminal(outcome.Status, outcome.Reference))
                return row with { Status = outcome.Status, Reference = outcome.Reference };
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        catch (Exception) { /* A lost reply never permits another dispatch. */ }
        return row with { Status = "unknown" };
    }

    async ValueTask<TransactionRecord> Finish(TransactionRecord row, TransactionRecord next, CancellationToken token)
    {
        // At most two forward transitions, even if a worker races recovery.
        for (int i = 0; i < 2; i++)
        {
            if (row.Route != next.Route) throw new TransactionException("inconsistent");
            if (!row.Pending)
            {
                if (!next.Pending && row != next) throw new TransactionException("inconsistent");
                return row;
            }
            if (row == next) return row;
            if (await Stored(() => store.CompareAndSetAsync("transactions:v1:" + row.Key,
                    row.Encode(), next.Encode(), token: token), token)) return next;
            row = await Read(row, token);
        }
        return row == next ? row : throw new TransactionException("inconsistent");
    }

    /// <summary>Reauthorize every time. Only a confirmed insert dispatches.</summary>
    public async ValueTask<TransactionRecord> ExecuteAsync(TransactionIntent intent, string route,
        TransactionAuthorization authorize, TransactionAction dispatch, CancellationToken token = default)
    {
        var claim = Claim(intent, route);
        if (dispatch is null) throw new TransactionException("invalid");
        await Permit(authorize, token);
        if (!await Stored(() => store.AddAsync("transactions:v1:" + claim.Key, claim.Encode(), token: token), token))
            return await Read(claim, token);
        return await Finish(claim, await Resolve(dispatch, claim, token), token);
    }

    /// <summary>Read the claim without contacting the provider.</summary>
    public async ValueTask<TransactionRecord> InspectAsync(TransactionIntent intent, TransactionAuthorization authorize,
        CancellationToken token = default)
    {
        var claim = Claim(intent, "inspect");
        await Permit(authorize, token);
        return await Read(claim, token);
    }

    /// <summary>Read authoritative provider evidence only. Never reissue the effect in lookup.</summary>
    public async ValueTask<TransactionRecord> RecoverAsync(TransactionIntent intent,
        TransactionAuthorization authorize, TransactionAction lookup, CancellationToken token = default)
    {
        if (lookup is null) throw new TransactionException("invalid");
        var row = await InspectAsync(intent, authorize, token);
        if (!row.Pending) return row;
        var next = await Resolve(lookup, row, token);
        return next.Pending ? await Read(row, token) : await Finish(row, next, token);
    }
}

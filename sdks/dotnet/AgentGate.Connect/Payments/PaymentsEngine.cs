using System.Text;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

/// <summary>Operations and versions supported by a host provider.</summary>
public sealed record AdapterCapabilities(string Name, string[] Versions, string[] Operations, bool Simulated);
/// <summary>Opaque handler reference and host-authorized dispatch. Never include an instrument.</summary>
public sealed record DispatchInput(string OperationId, string IdempotencyKey, Money Amount, string Payee, string HandlerId, string? Description);
/// <summary>Only a definitive refusal permits releasing a reservation immediately.</summary>
public sealed record DispatchResult(bool Ok, string? ProviderReference = null, string? Status = null, bool Definitive = false, string? Reason = null);
/// <summary>Authoritative processor response for a previous attempt.</summary>
public sealed record PaymentEvidence(string State, Money? Amount = null, string? Detail = null);

/// <summary>Implement this interface inside the merchant's trust boundary.</summary>
public interface IPaymentMethod
{
    /// <summary>Provider-supplied handler reference.</summary>
    string HandlerId { get; }
    /// <summary>Whether the provider deduplicates dispatches by key.</summary>
    bool Idempotent { get; }
    /// <summary>Stable method name and supported operations.</summary>
    AdapterCapabilities Capabilities { get; }
    /// <summary>Request one authorization or capture.</summary>
    ValueTask<DispatchResult> DispatchAsync(DispatchInput input, CancellationToken token);
    /// <summary>Retrieve evidence by key, optionally with a reference.</summary>
    ValueTask<PaymentEvidence> StatusAsync(string key, string? reference, CancellationToken token);
}
/// <summary>Optional additional receipt archive. The authoritative journal is still required.</summary>
public interface IReceiptStore
{
    /// <summary>Private lookup. Keep the principal ID for authorization.</summary>
    ValueTask<JsonObject?> GetAsync(string operationId, CancellationToken token);
    /// <summary>Save a finalized merchant receipt.</summary>
    ValueTask SaveAsync(JsonObject receipt, CancellationToken token);
}
/// <summary>Verify both AP2 mandates against an exact total and one merchant.</summary>
public interface IPaymentConsentVerifier
{
    /// <summary>Stable merchant identifier.</summary>
    string MerchantId { get; }
    /// <summary>Return the verified checkout hash and receipt references, or refuse the operation.</summary>
    ValueTask<JsonObject> VerifyPairAsync(JsonObject mandates, Money total, JsonArray items, CancellationToken token);
}

/// <summary>A process-local simulator for development and explicit sandbox tests.</summary>
public sealed class SandboxMethod(IEnumerable<string>? behaviors = null, string handlerId = "sandbox-handler", bool allowInProduction = false) : IPaymentMethod
{
    private readonly Lock sync = new();
    private readonly Queue<string> pending = new(behaviors ?? []);
    private readonly Dictionary<string, (DispatchInput Input, DispatchResult Result)> ledger = new();
    private readonly List<DispatchInput> calls = [];
    private bool Blocked => !allowInProduction && !SandboxAccess.Allowed;
    internal bool ExplicitlyAllowed => allowInProduction;
    /// <inheritdoc/>
    public string HandlerId => handlerId;
    /// <inheritdoc/>
    public bool Idempotent => true;
    /// <inheritdoc/>
    public AdapterCapabilities Capabilities => new("sandbox", ["1"], ["dispatch", "status"], true);
    /// <summary>Snapshot of all simulated dispatch attempts.</summary>
    public DispatchInput[] Dispatches { get { lock (sync) return [.. calls]; } }
    /// <summary>Simulated successful captures.</summary>
    public int Captures { get { lock (sync) return ledger.Count; } }
    /// <inheritdoc/>
    public ValueTask<DispatchResult> DispatchAsync(DispatchInput input, CancellationToken token)
    {
        if (Blocked) return ValueTask.FromResult(new DispatchResult(false, Definitive: true, Reason: "SandboxMethod is simulated and refuses to run in production"));
        lock (sync)
        {
            calls.Add(input);
            if (ledger.TryGetValue(input.IdempotencyKey, out var prior)) return ValueTask.FromResult(prior.Result);
            pending.TryDequeue(out var behavior);
            if (behavior == "fail-before") return ValueTask.FromResult(new DispatchResult(false, Definitive: true, Reason: "sandbox: declined before processing"));
            if (behavior == "fail-ambiguous") return ValueTask.FromResult(new DispatchResult(false, Reason: "sandbox: connection lost, outcome unknown"));
            var result = new DispatchResult(true, $"sbx_{ledger.Count + 1}", "captured");
            ledger[input.IdempotencyKey] = (input, result);
            if (behavior == "commit-then-drop") throw new IOException("sandbox: response dropped after commit");
            return ValueTask.FromResult(result);
        }
    }
    /// <inheritdoc/>
    public ValueTask<PaymentEvidence> StatusAsync(string key, string? reference, CancellationToken token)
    {
        lock (sync) return ValueTask.FromResult(!Blocked && ledger.TryGetValue(key, out var item)
            ? new PaymentEvidence("captured", item.Input.Amount)
            : new PaymentEvidence("unknown", Detail: "no record for that idempotency key"));
    }
}

/// <summary>Durable payment orchestration. The host authorizes callers and resolves prices.</summary>
public sealed class PaymentsEngine(IStateStore store, IReadOnlyList<IPaymentMethod> methods)
{
    internal void CheckSandbox(AgentGateway gateway)
    {
        if (!gateway.AllowsSandbox && methods.Any(m => m.Capabilities.Simulated &&
            m is not SandboxMethod { ExplicitlyAllowed: true }))
            throw new InvalidOperationException("Sandbox payments require a loopback host or AGENTGATE_ALLOW_SANDBOX=1.");
    }

    /// <summary>Shared, single-owner operation journal.</summary>
    public OperationJournal Journal { get; init; } = new(store);
    /// <summary>Optional archive, in addition to state-backed evidence.</summary>
    public IReceiptStore? Receipts { get; init; }
    /// <summary>Host limits on tool invocation.</summary>
    public ToolPolicy? Policy { get; init; }
    /// <summary>Require a different human approver before dispatch.</summary>
    public ApprovalGate? Approvals { get; init; }
    /// <summary>Shared spend limits.</summary>
    public SpendBudget? Budget { get; init; }
    /// <summary>Require verified mandates when configured.</summary>
    public IPaymentConsentVerifier? Ap2 { get; init; }
    /// <summary>Clock for receipt timestamps.</summary>
    public TimeProvider Clock { get; init; } = TimeProvider.System;
    /// <summary>Resolve a named method, defaulting to the first configured adapter.</summary>
    public IPaymentMethod Method(string? name = null)
    {
        if (methods.Count == 0) throw new InvalidOperationException("No payment method is configured on this host");
        if (string.IsNullOrEmpty(name)) return methods[0];
        return methods.FirstOrDefault(m => m.Capabilities.Name == name)
            ?? throw new InvalidQuoteException("Invalid payment method");
    }
    private static string Terms(string id) => "payments:engine:terms:" + id;
    private static string Outcome(string id) => "payments:engine:outcome:" + id;
    private string Now() => SpendBudget.Stamp(Clock.GetUtcNow());
    internal static string Encode(string key) => Uri.EscapeDataString(key).Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
    private static string Txt(JsonNode? data, string key) => (string?)data?[key] ?? "";
    private static string Fallback(string id) => id.StartsWith("pay:", StringComparison.Ordinal) ? id[4..] : id;
    private static JsonObject Uncertain(string id, string note) => new() { ["result"] = "needs-reconcile", ["operationId"] = id, ["note"] = note };
    private static JsonObject Declined(string note) => new() { ["result"] = "declined", ["note"] = note };
    private static JsonObject Failed(string note) => new() { ["result"] = "failed", ["note"] = note, ["definitive"] = true };
    private static JsonObject Unknown(string note) => new() { ["result"] = "still-unknown", ["note"] = note };
    private ValueTask Save(JsonObject receipt, string key, string? method, CancellationToken token) =>
        store.SetAsync(Outcome(Txt(receipt, "operationId")), new JsonObject { ["receipt"] = receipt.DeepClone(), ["providerKey"] = key, ["method"] = method }, token: token);

    /// <summary>Trusted lookup. Verify the owner and remove principalId before returning to a caller.</summary>
    public async ValueTask<JsonObject?> ReceiptAsync(string id, CancellationToken token = default)
    {
        // Either store can learn about a reversal first. Prefer the durable
        // outcome when both stores still permit fulfillment.
        static bool BlocksFulfillment(JsonObject? receipt) =>
            receipt != null && (string?)receipt["status"] is not ("authorized" or "captured");

        var recorded = (await store.GetAsync(Outcome(id), token))?["receipt"] as JsonObject;
        if (Receipts == null || BlocksFulfillment(recorded)) return recorded?.DeepClone().AsObject();
        var archived = await Receipts.GetAsync(id, token);
        var chosen = BlocksFulfillment(archived) ? archived : recorded ?? archived;
        return chosen?.DeepClone().AsObject();
    }
    private static bool MatchesPayment(PaymentEvidence status, Money total) =>
        status.Amount is not { } amount ||
        (amount.Format == total.Format && amount.Minor <= total.Minor && (amount.Minor > 0 || status.State == "failed"));

    private JsonObject Evidence(JsonObject row, PaymentEvidence status, string merchant, Money amount, string? reference)
    {
        var receipt = new JsonObject
        {
            ["operationId"] = Txt(row, "id"),
            ["principalId"] = Txt(row, "principalId"),
            ["status"] = status.State,
            ["payee"] = merchant,
            ["total"] = (status.State == "failed" ? amount : status.Amount ?? amount).ToJson(),
            ["at"] = Now(),
            ["nextAction"] = "Reconciled from provider evidence.",
            ["supportReference"] = Txt(row, "id")
        };
        if (reference != null) receipt["providerReference"] = reference;
        return receipt;
    }
    private async ValueTask<JsonObject?> Recover(JsonObject row, string payee, Money total, string? method, CancellationToken token)
    {
        var id = Txt(row, "id");
        var saved = await store.GetAsync(Terms(id), token);
        var prior = await store.GetAsync(Outcome(id), token);
        var key = (string?)prior?["providerKey"] ?? (string?)saved?["providerKey"] ?? Fallback(id);
        var name = (string?)prior?["method"] ?? (string?)saved?["method"] ?? method;
        var reference = (string?)saved?["providerReference"] ?? (string?)prior?["receipt"]?["providerReference"] ?? (string?)row["resultRef"];
        var status = await Method(name).StatusAsync(key, reference, token);
        if (status.State is not ("authorized" or "captured" or "failed" or "refunded")) return null;
        var expected = saved?["total"] is { } m ? Money.Read(m) : total;
        if (!MatchesPayment(status, expected)) return null;
        var receipt = Evidence(row, status, (string?)saved?["merchant"] ?? payee, expected, reference);
        await Save(receipt, key, name, token);
        return receipt;
    }
    private async ValueTask<JsonObject?> Replay(JsonObject row, string merchant, Money total, string? method, CancellationToken token)
    {
        var id = Txt(row, "id");
        var state = Txt(row, "status");
        switch (state)
        {
            case "pending": return null;
            case "running": return Uncertain(id, "Another worker is processing this payment");
            case "unknown": return Uncertain(id, "A previous attempt has an unknown outcome; reconcile against the provider before paying again");
            case "cancelled" when (string?)row["cancelledFrom"] == "running":
                return Uncertain(id, "This payment was cancelled in flight. Check the provider before paying again.");
            case "cancelled": return Declined("This payment was cancelled");
            case "failed":
            case "reconciled" when (string?)row["reconciledAs"] == "failed":
                var note = state == "failed" ? "This payment already failed definitively" : "This payment failed definitively at the provider (reconciled)";
                if ((string?)row["error"] is { } reason) note += ": " + reason;
                return Failed(note + ". Start a new operation with a new idempotency key.");
            case "reconciled" when (string?)row["reconciledAs"] != "succeeded":
                return Uncertain(id, "This payment was reconciled without a definite outcome; check the provider before paying again");
        }
        var receipt = await ReceiptAsync(id, token);
        if (receipt == null)
        {
            try { receipt = await Recover(row, merchant, total, method, token); }
            catch (Exception) when (!token.IsCancellationRequested) { receipt = null; }
        }
        if (receipt == null || Txt(receipt, "status") is not ("authorized" or "captured" or "refunded" or "failed"))
            return Uncertain(id, "This payment completed, but its receipt is unavailable and the provider could not confirm the outcome; reconcile against the provider before paying again");
        if (Txt(receipt, "status") == "failed") return Failed("The provider reports that this payment failed after it was accepted. Start a new operation with a new idempotency key.");
        return new JsonObject { ["result"] = "already-paid", ["receipt"] = receipt };
    }
    private static string Hold(JsonObject row) => Txt(row, "id") + ":" + row["attempt"];

    internal static bool ValidKey(string key) =>
        !string.IsNullOrWhiteSpace(key) && key.EnumerateRunes().Take(256).Count() <= 255;

    private static async ValueTask Persist(Func<ValueTask> write)
    {
        for (var i = 0; ; i++)
        {
            try { await write(); return; }
            catch (OperationTransitionException) { throw; }
            catch (Exception) when (i < 6) { await Task.Delay(20 << i); }
        }
    }

    private async ValueTask ReleaseHold(JsonObject row)
    {
        if (Budget != null)
            await Budget.TryReconcileAsync(Hold(row), "released", CancellationToken.None);
    }

    private ValueTask Confirm(JsonObject row, Money amount) => Budget == null ? ValueTask.CompletedTask
        : Persist(() => Budget.ConfirmAsync(Hold(row), Txt(row, "principalId"), Txt(row, "id"), amount));

    private static SortedSet<string> ConsentKeys(JsonObject? proof)
    {
        var keys = new SortedSet<string>(StringComparer.Ordinal);
        if (proof == null) return keys;
        keys.Add("payments:ap2:consent:" + Txt(proof, "checkoutHash"));
        if (proof["openClaimHashes"] is { } claims)
            foreach (var value in claims.AsArray())
            {
                if (AgentGateway.Str(value) is not { Length: > 0 } hash)
                    throw new ArgumentException("Invalid open mandate identity.");
                keys.Add("payments:ap2:open:" + hash);
            }
        return keys;
    }

    // A consent is consumed by one operation, including a later presentation
    // with different optional disclosures. Never free it on an ambiguous result.
    private static bool OwnsConsent(JsonNode? marker, string id, int attempt) =>
        (string?)marker?["operationId"] == id && ((int?)marker["attempt"] ?? 1) == attempt;

    private async ValueTask<bool> ClaimConsent(JsonObject claim, JsonObject? proof, CancellationToken token)
    {
        var id = (string)claim["id"]!;
        var attempt = (int)claim["attempt"]!;
        foreach (var name in ConsentKeys(proof))
        {
            var marker = new JsonObject { ["operationId"] = id, ["attempt"] = attempt, ["at"] = Clock.GetUtcNow().ToUnixTimeMilliseconds() };
            var prior = await store.GetAsync(name, token);
            bool claimed;
            if (prior == null)
                claimed = await store.AddAsync(name, marker, token: token);
            else if (OwnsConsent(prior, id, attempt))
                continue;
            else
            {
                // CAS would carry a legacy release's one-minute TTL into the new claim.
                var reusable = (string?)prior["status"] == "released"
                    ? AgentGateway.Str(prior["owner"]) is { Length: > 0 }
                    : (string?)prior["operationId"] == id && ((int?)prior["attempt"] ?? 1) < attempt;
                claimed = reusable && await store.CompareAndSetAsync(name, prior, marker, token: token);
            }
            if (!claimed && !OwnsConsent(await store.GetAsync(name, token), id, attempt))
            {
                await ReleaseConsent(claim, proof);
                return false;
            }
        }
        return true;
    }

    private async ValueTask ReleaseConsent(JsonObject claim, JsonObject? proof)
    {
        var id = (string)claim["id"]!;
        var attempt = (int)claim["attempt"]!;
        foreach (var name in ConsentKeys(proof))
        {
            var prior = await store.GetAsync(name);
            if (!OwnsConsent(prior, id, attempt)) continue;
            var released = new JsonObject { ["status"] = "released", ["owner"] = Guid.NewGuid().ToString() };
            await Persist(async () => { await store.CompareAndSetAsync(name, prior, released); });
        }
    }

    private async ValueTask<(string Id, string Key, JsonObject? Row, bool Conflict)> LocateAsync(
        Principal principal, string raw, CancellationToken token)
    {
        var scope = Arguments.HashArguments(new JsonArray("agentgate.payments.v2", principal.Id, Ap2?.MerchantId))[..16];
        var id = "pay2:" + scope + ":" + Encode(raw);
        var old = "pay:" + raw;
        var legacy = await Journal.GetAsync(old, token: token);
        var row = await Journal.GetAsync(id, token: token);
        return (string?)legacy?["principalId"] == principal.Id ? (old, raw, legacy, row != null) : (id, id, row, false);
    }

    internal async ValueTask<(bool Dispatched, bool Definitive)> AttemptAsync(
        Principal principal, string raw, string tool, CancellationToken token = default)
    {
        var (_, _, row, conflict) = await LocateAsync(principal, raw, token);
        if (conflict || row != null &&
            (Txt(row, "principalId") != principal.Id || Txt(row, "tool") != tool))
            return (true, false);
        return (string?)row?["status"] switch
        {
            null or "pending" => (false, false),
            "failed" => (false, true),
            "cancelled" when (string?)row?["cancelledFrom"] != "running" => (false, true),
            "reconciled" when (string?)row?["reconciledAs"] == "failed" => (false, true),
            _ => (true, false)
        };
    }

    private static JsonObject Identity(JsonObject input, string fp, Money amount) => new()
    {
        ["action"] = Txt(input, "action"),
        ["merchant"] = Txt(input, "merchant"),
        ["total"] = amount.ToTerms(),
        ["fingerprint"] = fp
    };

    /// <summary>Compute the approval identity for this payment.</summary>
    public static string Fingerprint(JsonObject input)
    {
        var terms = input.DeepClone().AsObject();
        terms["currency"] = Money.Read(terms["total"]).Format.Code;
        terms.Remove("metadata");
        return PaymentRules.TermsFingerprint(terms);
    }
    /// <summary>Submit immutable, host-priced terms. A lost result requires reconciliation.</summary>
    public ValueTask<JsonObject> PayAsync(Principal principal, JsonObject input, CancellationToken token = default) =>
        PayGuardedAsync(principal, input, null, token);

    internal async ValueTask<JsonObject> PayGuardedAsync(Principal principal, JsonObject input,
        Func<CancellationToken, ValueTask>? beforeDispatch, CancellationToken token)
    {
        var raw = Txt(input, "idempotencyKey");
        if (!ValidKey(raw)) throw new ArgumentException("A payment needs a stable idempotency key of at most 255 characters");
        var amount = Money.Read(input["total"]);
        var fp = Fingerprint(input);
        var tool = Txt(input, "tool");
        var merchant = Txt(input, "merchant");
        var method = (string?)input["method"];
        var args = Identity(input, fp, amount);
        var (id, key, existing, conflict) = await LocateAsync(principal, raw, token);
        if (conflict)
            return Uncertain(id, "Both a 2.0.1 and a scoped record exist for this key and owner. Reconcile against the provider before paying again.");
        var mismatch = $"Idempotency key '{raw}' was already used with different terms";
        if (existing != null)
        {
            // Reporting an existing result is independent of a policy change,
            // an exhausted allowance or the expiry of the original mandate.
            if (Txt(existing, "principalId") != principal.Id || Txt(existing, "tool") != tool ||
                Txt(existing, "argsHash") != Arguments.HashArguments(args)) return Declined(mismatch);
            if (await Replay(existing, merchant, amount, method, token) is { } replay) return replay;
        }
        var decision = Policy?.Decide(tool, principal);
        if (decision?.Effect == PolicyEffect.Deny) return Declined($"Policy {decision.Reason}: no payment was attempted");
        if (decision?.Effect == PolicyEffect.Ask && Approvals == null) return Declined($"Policy {decision.Reason}: a human approval is required but no approval channel is configured");
        JsonObject? proof = null;
        if (Ap2 != null)
        {
            if (input["mandates"] is not JsonObject mandates) return Declined("AP2: fresh Checkout and Payment Mandates are required for this payment");
            try { proof = await Ap2.VerifyPairAsync(mandates, amount, input["items"]!.AsArray(), token); }
            catch (ArgumentException ex) { return Declined("AP2: " + ex.Message); }
            if (string.IsNullOrEmpty(Txt(proof, "checkoutHash"))) return Declined("AP2: missing consent hash");
        }
        var provider = Method(method);
        var name = provider.Capabilities.Name;
        // Read host inputs before claiming a hold or consuming an approval.
        var request = new DispatchInput(id, key, amount, merchant, provider.HandlerId, (string?)input["description"]);
        if (id != "pay:" + raw) await Journal.FenceLegacyIdAsync("pay:" + raw, token);
        JsonObject row;
        try { row = (await Journal.BeginAsync(tool, args, principal, id, provider.Idempotent, token)).Record; }
        catch (OperationConflictException) { return Declined(mismatch); }
        if (await Replay(row, merchant, amount, method, token) is { } prior) return prior;
        if (Approvals != null)
        {
            var approval = await Approvals.CheckAsync(principal, tool, args, independent: true, token: token);
            if (Txt(approval, "kind") == "pending") return new JsonObject { ["result"] = "needs-approval", ["approvalId"] = Txt(approval, "id"), ["approvalUrl"] = Txt(approval, "url"), ["fingerprint"] = fp };
            if (Txt(approval, "kind") != "approved")
            {
                await Journal.FinishPaymentAsync(row, "failed", "approval denied");
                return Declined("The payment was denied");
            }
        }
        token.ThrowIfCancellationRequested();
        JsonObject claim;
        try { claim = await Journal.StartAsync(id); }
        catch (OperationTransitionException) { return Uncertain(id, "Another worker is processing this payment"); }
        var terms = new JsonObject
        {
            ["merchant"] = merchant,
            ["total"] = amount.ToJson(),
            ["fingerprint"] = fp,
            ["method"] = name,
            ["providerKey"] = key,
            ["idempotencyKey"] = raw
        };
        if (proof != null) terms["ap2"] = proof.DeepClone();
        var attempt = new PaymentAttempt(claim, request, terms, principal, tool, name);
        var refusal = await PrepareDispatchAsync(attempt, decision?.Rule, beforeDispatch, token);
        if (refusal != null) return refusal;

        // Once the grant is committed the host must record the result even
        // if the caller disconnects. The provider has its own deadline.
        return await DispatchPaymentAsync(attempt, provider);
    }

    private sealed record PaymentAttempt(
        JsonObject Claim, DispatchInput Request, JsonObject Terms,
        Principal Principal, string Tool, string Method)
    {
        public JsonObject? Consent => Terms["ap2"] as JsonObject;
    }

    private async ValueTask<JsonObject?> PrepareDispatchAsync(
        PaymentAttempt attempt, PolicyRule? rule,
        Func<CancellationToken, ValueTask>? beforeDispatch, CancellationToken token)
    {
        var claim = attempt.Claim;
        var proof = attempt.Consent;
        var id = attempt.Request.OperationId;
        var holdRequested = false;
        try
        {
            if (!await ClaimConsent(claim, proof, token))
            {
                await Journal.FinishPaymentAsync(claim, "failed", "consent already redeemed by another operation");
                return Declined("AP2: this signed consent was already redeemed by another payment operation. Present fresh mandates.");
            }
            await store.SetAsync(Terms(id), attempt.Terms, token: token);
            if (Budget != null)
            {
                holdRequested = true;
                await Budget.ReserveAsync(Hold(claim), attempt.Principal.Id, id, attempt.Request.Amount, token: token);
            }
            token.ThrowIfCancellationRequested();
            // The ACP request and session leases may have changed during
            // approval, consent verification or slow external storage access.
            if (beforeDispatch != null) await beforeDispatch(token);
            var current = await Journal.GetAsync(id, token: token);
            if (!JsonNode.DeepEquals(claim, current))
            {
                if (holdRequested && Txt(current, "status") == "cancelled" && JsonNode.DeepEquals(current?["attempt"], claim["attempt"]))
                    await ReleaseHold(claim);
                await ReleaseConsent(claim, proof);
                return Uncertain(id, "The operation changed before dispatch. Check its status.");
            }
            token.ThrowIfCancellationRequested();
            // Consume a bounded grant only after the final asynchronous check.
            if (Policy != null && !Policy.Consume(attempt.Tool, attempt.Principal, rule))
            {
                await ReleaseHold(claim);
                await ReleaseConsent(claim, proof);
                await Journal.FinishPaymentAsync(claim, "failed", "policy: the permitted use was exhausted by a concurrent call");
                return Declined("Policy: the permitted use was exhausted by a concurrent call. Nothing was dispatched.");
            }
            return null;
        }
        catch (BudgetExceededException ex)
        {
            await ReleaseConsent(claim, proof);
            await Journal.FinishPaymentAsync(claim, "failed", "budget: " + ex.Message);
            return Declined("Spend limit reached: " + ex.Message);
        }
        catch
        {
            await InterruptBeforeDispatchAsync(attempt, holdRequested);
            throw;
        }
    }

    private async ValueTask InterruptBeforeDispatchAsync(PaymentAttempt attempt, bool holdRequested)
    {
        // A pending retry can reuse this hold ID. Keep the journal transition
        // last and try each cleanup even if the previous write failed.
        try
        {
            try { await ReleaseConsent(attempt.Claim, attempt.Consent); }
            finally
            {
                // ReserveAsync may have committed before throwing. Only release
                // a hold matching the complete request in the CAS snapshot.
                if (holdRequested && Budget != null)
                    await Persist(async () =>
                    {
                        await Budget.TryReconcileAsync(Hold(attempt.Claim), "released", CancellationToken.None,
                            (attempt.Principal.Id, attempt.Request.OperationId, attempt.Request.Amount));
                    });
            }
        }
        finally { await Journal.InterruptPaymentAsync(attempt.Claim, dispatched: false); }
    }

    private async ValueTask<JsonObject> DispatchPaymentAsync(PaymentAttempt attempt, IPaymentMethod provider)
    {
        var claim = attempt.Claim;
        var request = attempt.Request;
        var id = request.OperationId;
        DispatchResult result;
        try
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(1));
            var dispatchToken = deadline.Token;
            result = await Task.Run(async () => await provider.DispatchAsync(request, dispatchToken), dispatchToken)
                .WaitAsync(dispatchToken);
        }
        catch (Exception)
        {
            await Journal.FinishPaymentAsync(claim, "unknown", "dispatch interrupted");
            return Uncertain(id, "The payment result is unknown. Reconcile against the provider before paying again.");
        }
        if (!result.Ok && result.Definitive)
        {
            await ReleaseHold(claim);
            await ReleaseConsent(claim, attempt.Consent);
            await Journal.FinishPaymentAsync(claim, "failed", result.Reason ?? "declined");
            return Failed(result.Reason ?? "declined");
        }
        if (!result.Ok || result.Status is not ("captured" or "authorized") || string.IsNullOrEmpty(result.ProviderReference))
        {
            var reason = result.Reason ?? "Unverified dispatch";
            await Journal.FinishPaymentAsync(claim, "unknown", reason);
            return Uncertain(id, "Unverified result: " + reason);
        }
        return await RecordProviderEvidenceAsync(attempt, result.Status, result.ProviderReference);
    }

    private async ValueTask<JsonObject> RecordProviderEvidenceAsync(
        PaymentAttempt attempt, string status, string reference)
    {
        var claim = attempt.Claim;
        var request = attempt.Request;
        var id = request.OperationId;
        var terms = attempt.Terms.DeepClone().AsObject();
        terms["providerReference"] = reference;
        var receipt = new JsonObject
        {
            ["operationId"] = id,
            ["principalId"] = attempt.Principal.Id,
            ["supportReference"] = id,
            ["payee"] = request.Payee,
            ["status"] = status,
            ["total"] = request.Amount.ToJson(),
            ["at"] = Now(),
            ["providerReference"] = reference,
            ["nextAction"] = status == "captured" ? "Nothing further is needed." : "The payment is authorized; capture completes it."
        };
        try
        {
            await Persist(() => store.SetAsync(Terms(id), terms));
            await Persist(() => Save(receipt, request.IdempotencyKey, attempt.Method, CancellationToken.None));
            await Confirm(claim, request.Amount);
            if (!await Journal.FinishPaymentAsync(claim, "succeeded", reference))
                return Uncertain(id, "The payment operation changed after dispatch. Check its status.");
        }
        catch
        {
            await Journal.InterruptPaymentAsync(claim, dispatched: true);
            return Uncertain(id, "Payment evidence could not be saved. Check the provider before paying again.");
        }
        await ExpireSettledTermsAsync(id, terms);
        if (Receipts != null) await Receipts.SaveAsync(receipt.DeepClone().AsObject(), CancellationToken.None);
        return new JsonObject { ["result"] = "paid", ["receipt"] = receipt };
    }

    private async ValueTask ExpireSettledTermsAsync(string id, JsonNode terms)
    {
        try
        {
            await store.CompareAndSetAsync(Terms(id), terms, terms, TimeSpan.FromDays(1));
        }
        catch (Exception)
        {
            // A failed cleanup after success may only retain the evidence longer.
        }
    }

    private async ValueTask FinalizeAsync(string id, string result, string? reference = null, string? detail = null)
    {
        try
        {
            await Persist(async () => { await Journal.ReconcileAsync(id, result, reference, note: detail); });
        }
        catch (OperationTransitionException)
        {
            var current = await Journal.GetAsync(id);
            if ((string?)current?["status"] != "reconciled" || (string?)current?["reconciledAs"] != result) throw;
        }
    }

    /// <summary>Recover a lost response or refresh the evidence for an existing success without redispatching.</summary>
    public async ValueTask<JsonObject> ReconcileAsync(string id, CancellationToken token = default)
    {
        var row = await Journal.GetAsync(id, token: token);
        if (row == null) return Unknown("No operation with that id");
        // A crashed worker must not keep an operation running forever. The
        // status-only recovery delay is twice the bounded dispatch timeout.
        if ((Txt(row, "status") == "running" || Txt(row, "status") == "cancelled" && Txt(row, "cancelledFrom") == "running") &&
            DateTimeOffset.TryParse(Txt(row, "updatedAt"), System.Globalization.CultureInfo.InvariantCulture,
                System.Globalization.DateTimeStyles.RoundtripKind, out var claimedAt) && Clock.GetUtcNow() - claimedAt >= TimeSpan.FromMinutes(2))
        {
            await Journal.InterruptPaymentAsync(row, dispatched: true);
            row = await Journal.GetAsync(id, token: token);
            if (row == null) return Unknown("No operation with that id");
        }
        var terms = await store.GetAsync(Terms(id), token);
        JsonObject? receipt;
        if (Txt(row, "status") == "succeeded" || Txt(row, "status") == "reconciled" && Txt(row, "reconciledAs") == "succeeded")
        {
            var prior = await ReceiptAsync(id, token);
            var merchant = (string?)terms?["merchant"] ?? (string?)prior?["payee"];
            var total = terms?["total"] ?? prior?["total"];
            if (merchant == null || total == null) return Unknown("Neither the terms nor a receipt are recorded for this operation; repeat the payment call with the same idempotency key and terms to recover its outcome from the provider");
            try { receipt = await Recover(row, merchant, Money.Read(total), null, token); }
            catch (Exception) when (!token.IsCancellationRequested) { return Unknown("The provider could not be asked"); }
            if (receipt == null) return Unknown("The provider does not know yet; try again later");
        }
        else if (Txt(row, "status") == "unknown")
        {
            if (terms == null) return Unknown($"Terms were not recorded; support must check the provider by idempotency key '{id}'");
            var key = (string?)terms["providerKey"] ?? Fallback(id);
            var method = (string?)terms["method"];
            var reference = (string?)terms["providerReference"];
            var proof = await Method(method).StatusAsync(key, reference, token);
            var expected = Money.Read(terms["total"]);
            if (!MatchesPayment(proof, expected)) return Unknown("The provider does not know yet; try again later");
            if (proof.State == "failed")
            {
                await ReleaseHold(row);
                await ReleaseConsent(row, terms["ap2"] as JsonObject);
                await FinalizeAsync(id, "failed", detail: proof.Detail);
                return new JsonObject { ["result"] = "failed", ["note"] = proof.Detail ?? "The provider reports failure" };
            }
            if (proof.State is not ("authorized" or "captured" or "refunded")) return Unknown("The provider does not know yet; try again later");
            receipt = Evidence(row, proof, Txt(terms, "merchant"), expected, reference);
            await Save(receipt, key, method, token);
            await Confirm(row, expected);
            await FinalizeAsync(id, "succeeded", reference);
            await ExpireSettledTermsAsync(id, terms);
        }
        else return Unknown($"Operation is {row["status"]}, nothing to reconcile");
        if (Receipts != null) await Receipts.SaveAsync(receipt.DeepClone().AsObject(), token);
        bool failed = Txt(receipt, "status") == "failed";
        return new JsonObject
        {
            ["result"] = failed ? "failed" : "succeeded",
            ["receipt"] = receipt,
            ["note"] = failed
            ? "The journal recorded success but the provider now reports failure; the recorded outcome was updated and needs review"
            : "Provider reports " + Txt(receipt, "status")
        };
    }
}

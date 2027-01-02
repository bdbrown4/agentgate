using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

/// <summary>Detached signed wire evidence and normalized operation. Never log request material.</summary>
public sealed record UcpRequest(string Operation, string Platform, string Transport, string Method, string Url,
    Dictionary<string, string> Headers, byte[] RawBody, JsonObject Body, string? Id = null, string? IdempotencyKey = null,
    string? Principal = null, JsonObject? ApprovedCheckout = null)
{
    /// <inheritdoc/>
    public override string ToString() => Operation;
    internal UcpRequest Snapshot() => this with
    {
        Headers = new Dictionary<string, string>(Headers, StringComparer.OrdinalIgnoreCase),
        RawBody = RawBody.ToArray(),
        Body = Body.DeepClone().AsObject(),
        ApprovedCheckout = ApprovedCheckout?.DeepClone().AsObject()
    };
    internal bool Unchanged(UcpRequest other) => Headers.Count == other.Headers.Count &&
        Headers.All(e => other.Headers.TryGetValue(e.Key, out var v) && v == e.Value) &&
        RawBody.SequenceEqual(other.RawBody) && JsonNode.DeepEquals(Body, other.Body) &&
        JsonNode.DeepEquals(ApprovedCheckout, other.ApprovedCheckout);
}

/// <summary>Return a public cart, checkout or order from authoritative merchant state.</summary>
public delegate ValueTask<JsonObject> UcpHandler(UcpRequest request, CancellationToken token);
/// <summary>Cart accepts a create-only handoff. Checkout requires all five delegates. Order only needs Get.</summary>
public sealed record UcpResource(UcpHandler? Create = null, UcpHandler? Get = null, UcpHandler? Update = null,
    UcpHandler? Cancel = null, UcpHandler? Complete = null);
/// <summary>The merchant owns authorization, durable execute-once semantics, approval and the final atomic commit.</summary>
public sealed record UcpCommerce(
    Func<UcpRequest, CancellationToken, ValueTask<string?>> Authorize,
    Func<JsonObject, Func<Task<JsonObject>>, CancellationToken, ValueTask<JsonObject>>? ExecuteOnce = null,
    Func<UcpRequest, JsonObject, CancellationToken, ValueTask<bool>>? ApproveCompletion = null,
    UcpResource? Cart = null, UcpResource? Checkout = null, UcpResource? Order = null);

public sealed partial class UcpGateway
{
    private bool Prepare(UcpCommerce config)
    {
        Require(config.Authorize != null);
        if (config.Cart != null || config.Checkout != null) Require(config.ExecuteOnce != null);
        if (config.Checkout != null) Require(config.ApproveCompletion != null);
        bool hand = config.Cart is { Get: null, Cancel: null, Update: null };
        void Add(string key, UcpHandler? callback)
        {
            Require(callback != null);
            callbacks[key] = callback;
        }
        void Mount(string name, UcpResource? r)
        {
            if (r == null) return;
            Add("create_" + name, r.Create);
            if (name == "cart" && hand) return;
            Add("get_" + name, r.Get); Add("update_" + name, r.Update); Add("cancel_" + name, r.Cancel);
            if (name == "checkout") Add("complete_checkout", r.Complete);
        }
        Mount("cart", config.Cart); Mount("checkout", config.Checkout);
        if (config.Order != null) Add("get_order", config.Order.Get);
        Require(callbacks.Count > 0);
        return hand;
    }
    private static readonly Lazy<HashSet<string?>> PrivateFields = new(() => Contracts!["privateFields"]!.AsArray().Select(Str).ToHashSet());
    private static readonly Regex LinkField = new(@"(?i:(?:^|[_-])url)\z|(?:URL|Url)\z", RegexOptions.NonBacktracking);
    private void PublicFields(JsonNode? v, int depth = 0, bool card = false)
    {
        Check(depth <= 48);
        if (v is JsonArray arr) foreach (var item in arr) PublicFields(item, depth + 1, card);
        if (v is JsonObject obj) foreach (var (name, field) in obj)
        {
            var key = string.Concat(name.Where(c => !char.IsWhiteSpace(c) && c is not ('_' or '.' or '-'))).ToLowerInvariant();
            Check(!PrivateFields.Value.Contains(key) && !(key == "number" && (card || Str(obj["type"]) == "card")));
            if (LinkField.IsMatch(name))
            {
                // Allow the configured HTTP loopback origin for local handoff only.
                // Other links (including nested ones) must always use HTTPS.
                var local = depth == 0 && name == "continue_url" ? new Uri(site) : null;
                Check(Doctor.ProfileUrl(field, local: local));
            }
            PublicFields(field, depth + 1, key is "card" or "creditcard");
        }
    }
    private JsonObject CheckMerchant(JsonObject result, JsonObject schema, UcpRequest ctx, HashSet<string> allowed)
    {
        var v = JsonNode.Parse(result.ToJsonString())!.AsObject();
        Check(GatewaySchema.Validate(schema, v) == null && (ctx.Id == null || Str(v["id"]) == ctx.Id));
        PublicFields(v);
        if (v["payment"]?["instruments"] is JsonArray instruments)
            foreach (var i in instruments) Check(allowed.Contains(Str(i!["handler_id"])!));
        if (Str(v["continue_url"]) is { } link) Check(new Uri(link).GetLeftPart(UriPartial.Authority) == site);
        HashSet<string> seen = [];
        foreach (var item in v["line_items"]!.AsArray())
        {
            Check(seen.Add(Str(item!["id"])!));
            if (item["quantity"] is JsonObject quantity)
            {
                var n = Amount(quantity["total"]); var k = Amount(quantity["fulfilled"]);
                var expected = n == 0 ? "removed" : k == n ? "fulfilled" : k > 0 ? "partial" : "processing";
                Check(k <= n && Str(item["status"]) == expected);
            }
        }
        var total = v["totals"]!.AsArray().Where(t => Str(t!["type"]) == "total").ToList();
        Check(total.Count == 1 && Amount(total[0]!["amount"]) >= 0);
        var status = Str(v["status"]);
        Check(status != "requires_escalation" || v["continue_url"] != null);
        Check((status == "completed") == v.ContainsKey("order"));
        if (ctx.Operation == "cancel_checkout") Check(status == "canceled");
        if (ctx.Operation == "complete_checkout") Check(status is "completed" or "complete_in_progress" or "requires_escalation");
        if (ctx.Operation is "create_checkout" or "update_checkout") Check(status is not ("completed" or "complete_in_progress" or "canceled"));
        if (status is "ready_for_complete" or "completed" or "canceled") Check(v["actions"] is not JsonObject { Count: > 0 });
        return v;
    }
    private async ValueTask<JsonObject> CommerceAsync(Operation op, UcpRequest input, HashSet<string> allowed, CancellationToken token)
    {
        var action = op.Name.Split('_')[0];
        var body = input.Body.DeepClone().AsObject();
        if (action == "complete") body.Remove("cart_id");
        if (action == "create" && Str(body["cart_id"]) != null)
        {
            body.Remove("line_items"); body.Remove("context"); body.Remove("buyer");
        }
        if (op.Schema == null ? body.Count > 0 : GatewaySchema.Validate(op.Schema, body) != null)
            throw new UcpError(400, "invalid_request", "Invalid UCP commerce request.");
        var original = input with { Body = body }; var decision = original.Snapshot();
        var principal = await merchant!.Authorize(decision, token);
        if (string.IsNullOrWhiteSpace(principal) || !original.Unchanged(decision))
            throw new UcpError(403, "forbidden", "UCP operation not authorized.");
        var ctx = original with { Principal = principal };
        var schema = Contracts["outputs"]![op.Capability == "cart" && handoff ? "handoff" : op.Capability]!.AsObject();
        async Task<JsonObject> Run(UcpRequest request)
        {
            token.ThrowIfCancellationRequested();
            return CheckMerchant(await callbacks[request.Operation](request.Snapshot(), token), schema, request, allowed);
        }
        token.ThrowIfCancellationRequested();
        if (action == "get") return await Run(ctx);
        var key = new JsonObject
        {
            ["operation"] = op.Name,
            ["principal"] = principal,
            ["platform"] = ctx.Platform,
            ["idempotencyKey"] = ctx.IdempotencyKey,
            ["body"] = body.DeepClone()
        };
        if (ctx.Id != null) key["id"] = ctx.Id;
        key["fingerprint"] = Arguments.HashArguments(key);
        key.Remove("body");
        async Task<JsonObject> Write()
        {
            if (action != "complete") return await Run(ctx);
            var read = ctx with { Operation = "get_checkout", Body = new(), IdempotencyKey = null };
            var current = await Run(read);
            token.ThrowIfCancellationRequested();
            var until = Str(current["expires_at"]) is { } at ? DateTimeOffset.Parse(at, CultureInfo.InvariantCulture) : DateTimeOffset.MaxValue;
            if (Str(current["status"]) != "ready_for_complete" || until <= DateTimeOffset.UtcNow)
                throw new UcpError(409, "checkout_not_ready", "Checkout is not ready for completion.");
            var proposal = ctx.Snapshot(); var terms = current.DeepClone().AsObject();
            if (!await merchant.ApproveCompletion!(proposal, terms, token) || !proposal.Unchanged(ctx) ||
                !JsonNode.DeepEquals(terms, current) || until <= DateTimeOffset.UtcNow)
                throw new UcpError(403, "approval_required", "Buyer approval required.");
            return await Run(ctx with { ApprovedCheckout = current });
        }
        var pending = new Lazy<Task<JsonObject>>(Write, LazyThreadSafetyMode.ExecutionAndPublication);
        var closed = 0;
        async Task<JsonObject> Once()
        {
            if (Volatile.Read(ref closed) != 0) throw new InvalidOperationException("Journal invocation closed.");
            return (await pending.Value).DeepClone().AsObject();
        }
        try
        {
            var value = await merchant.ExecuteOnce!(key, Once, token);
            return CheckMerchant(value, schema, ctx, allowed);
        }
        finally { Interlocked.Exchange(ref closed, 1); }
    }
}

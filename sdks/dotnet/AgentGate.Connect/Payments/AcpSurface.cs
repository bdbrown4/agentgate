using Microsoft.AspNetCore.Http;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

/// <summary>The only checkout item fields supplied by a buyer.</summary>
public sealed record AcpItem(string Id, int Quantity);
/// <summary>A merchant price in minor units.</summary>
public sealed record AcpPricedItem(string Id, int Quantity, long UnitAmount, string? Name = null);
/// <summary>Merchant-computed charges for the current cart. Discount is a positive deduction.</summary>
public sealed record AcpTotals(string Currency, long Subtotal, long Total, long Tax = 0, long Shipping = 0, long Discount = 0);
/// <summary>Transient input to ValidateTokenAsync and RedeemTokenAsync. Never log the token.</summary>
public sealed record AcpTokenInput(string HandlerId, string Token, string PrincipalId, Money Amount, JsonObject Session)
{
    /// <inheritdoc/>
    public override string ToString() => "ACP token [redacted]";
}
/// <summary>Merchant-owned prices and settlement. Implement callbacks on trusted infrastructure only.</summary>
public abstract class AcpMerchantHost(string name, string currency)
{
    /// <summary>Merchant label used for terms and receipts.</summary>
    public string Name { get; } = name;
    /// <summary>One ISO 4217 currency with its standard minor unit.</summary>
    public string Currency { get; } = currency;
    /// <summary>Look up authoritative catalog prices. Do not trust amounts from the caller.</summary>
    public abstract ValueTask<AcpPricedItem[]> LineItemsAsync(AcpItem[] items, CancellationToken token);
    /// <summary>Compute totals including any tax, discounts and shipping.</summary>
    public abstract ValueTask<AcpTotals> TotalsAsync(AcpPricedItem[] items, CancellationToken token);
    /// <summary>Price the validated selection. Override this overload when
    /// offering more than one delivery option. Recompute from your own rates.</summary>
    public virtual ValueTask<AcpTotals> TotalsAsync(AcpPricedItem[] items, JsonArray selected, CancellationToken token)
    {
        if (selected.Count != 0 && FulfillmentOptions().Count != 1)
            throw new ArgumentException("Configure pricing for the selected fulfillment option.");
        return TotalsAsync(items, token);
    }
    /// <summary>Public payment handler descriptions.</summary>
    public abstract JsonArray Handlers();
    /// <summary>Public fulfillment options.</summary>
    public virtual JsonArray FulfillmentOptions() => [];
    /// <summary>Verify a token before dispatch without consuming it. Refuse by throwing.</summary>
    public virtual ValueTask ValidateTokenAsync(AcpTokenInput input, CancellationToken token) => ValueTask.CompletedTask;
    /// <summary>Redeem once per session. Return an opaque reference and safely replay after an outage.</summary>
    public abstract ValueTask<string> RedeemTokenAsync(AcpTokenInput input, CancellationToken token);
    /// <summary>Produce a signed statement covering this revision. Required when AP2 is enabled.</summary>
    public virtual ValueTask<string?> SignCheckoutAsync(JsonObject terms, CancellationToken token) => ValueTask.FromResult<string?>(null);
    /// <summary>Safely recover an existing order by operation ID when a retry follows an outage.</summary>
    public abstract ValueTask<JsonObject> CreateOrderAsync(JsonObject session, string reference, string operationId, CancellationToken token);
    /// <summary>Look up a merchant-side order.</summary>
    public virtual ValueTask<JsonObject?> GetOrderAsync(string id, CancellationToken token = default) => ValueTask.FromResult<JsonObject?>(null);
}

/// <summary>Experimental ACP checkout backed by the merchant's payment engine, state store and checkout signer.</summary>
public sealed partial class AcpSurface(PaymentsEngine engine, AcpMerchantHost merchant, IStateStore store)
{
    /// <summary>Session wire version.</summary>
    public const string Snapshot = "2026-04-17";
    /// <summary>Accepted API-Version values.</summary>
    public static IReadOnlyList<string> SupportedVersions => [Snapshot, "2026-01-16"];
    /// <summary>Session time source for tests and deployments.</summary>
    public TimeProvider Clock { get; init; } = TimeProvider.System;
    /// <summary>How long a checkout may remain open.</summary>
    public TimeSpan SessionTtl { get; init; } = TimeSpan.FromDays(1);
    /// <summary>Replay protection window.</summary>
    public TimeSpan IdempotencyTtl { get; init; } = TimeSpan.FromDays(1);
    /// <summary>Require an AP2 verifier at mount time.</summary>
    public bool RequireAp2 { get; init; }
    /// <summary>Map an offered handler to an installed payment method.</summary>
    public Func<JsonObject, string?>? Method { get; init; }
    private MoneyFormat Format => MoneyFormat.Iso4217(merchant.Currency);
    private DateTimeOffset Now => Clock.GetUtcNow();
    private static string? Text(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var str) ? str : null;
    private static JsonObject Copy(JsonNode? n) => n!.DeepClone().AsObject();
    private static JsonObject View(JsonObject rec)
    {
        var v = Copy(rec["session"]);
        if (rec["order"] is JsonObject o) v["order"] = o.DeepClone();
        if (Text(rec["checkoutJwt"]) is string jwt) v["ap2_checkout_jwt"] = jwt;
        return v;
    }
    private sealed record Reply(int Status, JsonObject Body, bool Cache = false, JsonObject? Headers = null);
    private static Reply Error(int status, string code, string message, string? param = null)
    {
        JsonObject b = new() { ["type"] = status >= 500 ? "processing_error" : "invalid_request", ["code"] = code, ["message"] = message };
        if (param is not null) b["param"] = param;
        return new(status, b);
    }
    private static Reply Ok(JsonObject rec) => new(200, View(rec), true);
    private static Reply Busy() => Error(409, "idempotency_in_flight", "A request with this Idempotency-Key is currently being processed")
        with
    { Headers = new JsonObject { ["Retry-After"] = "1" } };
    /// <summary>Read internal checkout state, including its owner. Never expose the raw record.</summary>
    public async ValueTask<JsonObject?> LoadAsync(string id, CancellationToken token = default) =>
        await store.GetAsync("acp:session:" + id, token) as JsonObject;
    /// <summary>Store an internal checkout. Use the HTTP routes for authenticated changes.</summary>
    public ValueTask SaveAsync(JsonObject rec, CancellationToken token = default)
    {
        CheckSize(rec);
        return store.SetAsync("acp:session:" + Text(rec["session"]!["id"]), rec, Retention(rec), token);
    }
    private static long Total(JsonObject s) => (long)s["totals"]!.AsArray().First(l => Text(l!["type"]) == "total")!["amount"]!;
    internal static JsonObject Line(string kind, string text, long amount) => new() { ["type"] = kind, ["display_text"] = text, ["amount"] = amount };
    private static AcpItem Item(JsonNode? v)
    {
        if (v is not JsonObject o || Text(o["id"]) is not { Length: > 0 } id ||
            !JsonNumber.SafeInteger(o["quantity"], out long n) || n is < 1 or > 1000)
            throw new ArgumentException("Invalid line item");
        return new AcpItem(id, (int)n);
    }
    private async Task<(JsonArray Lines, JsonArray Totals, JsonArray Terms, long Total)> Price(JsonArray items, JsonArray offered, JsonArray selected, CancellationToken token)
    {
        if (items.Count is < 1 or > 500) throw new ArgumentException("A basket must have 1 to 500 lines.");
        var requested = items.Select(Item).ToArray();
        ValidateSelection(selected, offered, requested);
        var lines = await merchant.LineItemsAsync([.. requested], token);
        static IEnumerable<AcpItem> Sorted(IEnumerable<AcpItem> src) => src.OrderBy(i => i.Id, StringComparer.Ordinal).ThenBy(i => i.Quantity);
        if (!Sorted(requested).SequenceEqual(Sorted(lines.Select(l => new AcpItem(l.Id, l.Quantity))))) throw new ArgumentException("Different basket");
        long subtotal = 0;
        JsonArray priced = [], terms = [];
        foreach (var l in lines)
        {
            var amount = checked(l.Quantity * new Money(l.UnitAmount, Format).Minor);
            subtotal = checked(subtotal + amount);
            var v = new JsonObject
            {
                ["id"] = l.Id,
                ["item"] = new JsonObject { ["id"] = l.Id },
                ["quantity"] = l.Quantity,
                ["unit_amount"] = l.UnitAmount,
                ["totals"] = new JsonArray(Line("items_base_amount", "Item(s) total", amount), Line("total", "Total", amount))
            };
            if (l.Name is not null) v["name"] = l.Name;
            priced.Add(v);
            terms.Add(new JsonObject { ["id"] = l.Id, ["quantity"] = l.Quantity, ["unit_amount"] = l.UnitAmount, ["subtotal"] = amount });
        }
        var t = await merchant.TotalsAsync(lines, selected.DeepClone().AsArray(), token);
        foreach (long n in new[] { subtotal, t.Total, t.Shipping, t.Discount, t.Tax }) _ = new Money(n, Format);
        if (t.Currency != merchant.Currency || t.Subtotal != subtotal || t.Total <= 0 || t.Total != subtotal + t.Shipping + t.Tax - t.Discount)
            throw new ArgumentException("Inconsistent totals");
        JsonArray amounts = [Line("items_base_amount", "Item(s) total", subtotal)];
        if (t.Discount > 0) amounts.Add(Line("discount", "Discount", -t.Discount));
        amounts.Add(Line("subtotal", "Subtotal", subtotal - t.Discount));
        if (t.Shipping > 0) amounts.Add(Line("fulfillment", "Fulfillment", t.Shipping));
        if (t.Tax > 0) amounts.Add(Line("tax", "Tax", t.Tax));
        amounts.Add(Line("total", "Total", t.Total));
        return (priced, amounts, terms, t.Total);
    }
    private async Task<Reply> Quote(JsonObject rec, JsonObject body, bool create, Mutation mutation, CancellationToken token)
    {
        var session = rec["session"]!.AsObject();
        try
        {
            var raw = body.ContainsKey("line_items") ? body["line_items"] : session["line_items"];
            var prior = session["selected_fulfillment_options"]?.AsArray() ?? [];
            var selected = body.ContainsKey("selected_fulfillment_options")
                ? body["selected_fulfillment_options"] as JsonArray ?? throw new ArgumentException("Invalid selection")
                : prior;
            var offered = merchant.FulfillmentOptions();
            var p = await Price(raw!.AsArray(), offered, selected, token);
            if (!create)
            {
                if (!JsonNode.DeepEquals(session["line_items"], p.Lines) || Total(session) != p.Total ||
                    !JsonNode.DeepEquals(prior, selected))
                {
                    rec["revision"] = (int)rec["revision"]! + 1;
                    rec.Remove("order");
                    rec.Remove("paymentAttempt");
                    session["links"] = new JsonArray();
                    session["messages"] = new JsonArray(new JsonObject
                    {
                        ["type"] = "warning",
                        ["code"] = "price_change",
                        ["content_type"] = "plain",
                        ["content"] = "The total changed: a previous approval or payment attempt no longer applies to these terms."
                    });
                }
                session["updated_at"] = SpendBudget.Stamp(Now);
            }
            if (body.ContainsKey("selected_fulfillment_options")) session["selected_fulfillment_options"] = selected.DeepClone();
            session["fulfillment_options"] = offered.DeepClone();
            session["line_items"] = p.Lines;
            session["totals"] = p.Totals;
            foreach (string k in new[] { "buyer", "fulfillment_details" })
                if (body.ContainsKey(k) && (!create || body[k] is not null)) session[k] = body[k]?.DeepClone();
            session["status"] = merchant.Handlers().Count > 0 ? "ready_for_payment" : "not_ready_for_payment";
            var jwt = await merchant.SignCheckoutAsync(new JsonObject
            {
                ["id"] = Text(session["id"]),
                ["merchant"] = merchant.Name,
                ["currency"] = merchant.Currency,
                ["line_items"] = p.Terms,
                ["selected_fulfillment_options"] = selected.DeepClone(),
                ["revision"] = (int)rec["revision"]!,
                ["total"] = p.Total
            }, token);
            rec.Remove("checkoutJwt");
            if (!string.IsNullOrEmpty(jwt)) rec["checkoutJwt"] = jwt;
        }
        catch (Exception) when (!token.IsCancellationRequested)
        {
            return Error(400, "invalid_checkout", "The merchant could not price or sign the requested checkout");
        }
        await mutation.SaveAsync(rec, Retention(rec), token);
        return Ok(rec);
    }
    private async Task<Reply> Create(string owner, JsonObject body, string idem, string? requestId, Mutation mutation, CancellationToken token)
    {
        if (body["line_items"] is not JsonArray) return Error(400, "missing_line_items", "line_items is required", "$.line_items");
        var now = Now;
        var s = new JsonObject
        {
            ["id"] = "cs_" + Guid.NewGuid().ToString(),
            ["protocol"] = new JsonObject { ["version"] = Snapshot },
            ["currency"] = merchant.Currency,
            ["messages"] = new JsonArray(),
            ["links"] = new JsonArray(),
            ["capabilities"] = new JsonObject { ["payment"] = new JsonObject { ["handlers"] = merchant.Handlers().DeepClone() } },
            ["created_at"] = SpendBudget.Stamp(now),
            ["updated_at"] = SpendBudget.Stamp(now),
            ["expires_at"] = SpendBudget.Stamp(now + SessionTtl)
        };
        if (body["metadata"] is not null) s["metadata"] = body["metadata"]!.DeepClone();
        var rec = new JsonObject { ["session"] = s, ["revision"] = 1, ["principalId"] = owner, ["createdAt"] = now.ToUnixTimeMilliseconds() };
        var result = await Quote(rec, body, true, mutation, token);
        if (result.Status != 200) return result;
        JsonObject headers = new() { ["Idempotency-Key"] = idem };
        if (!string.IsNullOrEmpty(requestId)) headers["Request-Id"] = requestId;
        return result with { Status = 201, Headers = headers };
    }

    private bool HasExpired(JsonObject session) =>
        Now >= DateTimeOffset.Parse(Text(session["expires_at"])!, CultureInfo.InvariantCulture);

    private async Task<Reply> Change(AgentGateway g, Principal who, string action, JsonObject rec, JsonObject body,
        Mutation mutation, CancellationToken token)
    {
        var s = rec["session"]!.AsObject();
        // Expiry bars new payments. Existing outcomes still need recovery.
        bool closed = Text(s["status"]) is "completed" or "canceled";
        if (!closed && Text(s["status"]) != "complete_in_progress" && HasExpired(s))
        {
            s["status"] = "expired";
            await mutation.SaveAsync(rec, Retention(rec), token);
            return Error(409, "session_expired", $"Checkout session '{s["id"]}' expired") with { Cache = true };
        }
        if (action == "complete") return await CompleteAsync(g, who, rec, body, mutation, token);
        if (Text(s["status"]) == "complete_in_progress") return Error(409, "payment_in_progress", "A payment is in progress or awaiting reconciliation");
        if (action == "cancel")
        {
            if (Text(s["status"]) == "completed") return Error(409, "session_completed", "The checkout already completed; a refund is a separate operation");
            if (!closed)
            {
                s["status"] = "canceled"; s["updated_at"] = SpendBudget.Stamp(Now);
                await mutation.SaveAsync(rec, Retention(rec), token);
            }
            return Ok(rec);
        }
        return closed ? Error(409, "session_closed", "The checkout is closed") : await Quote(rec, body, false, mutation, token);
    }

    private async Task<Reply> Dispatch(AgentGateway g, HttpContext ctx, Principal who, string prefix)
    {
        var token = ctx.RequestAborted;
        var req = ctx.Request;
        string version = req.Headers["API-Version"].ToString();
        if (version.Length == 0) return Error(400, "api_version_required", "API-Version header is required");
        if (!SupportedVersions.Contains(version)) return Error(400, "unsupported_api_version", "Unsupported API-Version");
        string path = AgentGateway.RequestPath(req);
        if (path.Contains("%2f", StringComparison.OrdinalIgnoreCase) || path.Contains('\uFFFD'))
            return Error(400, "invalid_session_id", "Malformed session id");
        var tail = path[g.Path(prefix).Length..].TrimStart('/').Split('/');
        var id = tail[0];
        string action;
        if (req.Method == "GET")
        {
            if (id.Length == 0 || tail.Length > 1) return Error(400, "invalid_session_id", "A single checkout session id is required");
            action = "get";
        }
        else if (tail.Length == 1) action = id.Length == 0 ? "create" : "update";
        else if (tail.Length == 2 && tail[1] is ("cancel" or "complete")) action = tail[1];
        else return Error(404, "unknown_endpoint", "Unknown checkout session endpoint");
        string idem = req.Headers["Idempotency-Key"].ToString().Trim();
        var body = new JsonObject();
        if (action != "get")
        {
            if (idem.Length == 0) return Error(400, "idempotency_key_required", "Idempotency-Key header is required");
            if (idem.Length > 255) return Error(400, "idempotency_key_invalid", "Idempotency-Key is longer than 255 characters");
            try
            {
                body = await AgentGateway.ReadJsonAsync(req.Body, token) as JsonObject ?? throw new JsonException();
            }
            catch (JsonException) { return Error(400, "invalid_json", "Expected a JSON body"); }
        }
        if (!who.Scopes.Contains("payments:pay") && (action == "complete" || !who.Scopes.Contains("payments:read")))
            return Error(403, "insufficient_scope", "This payment scope is required");
        async ValueTask<JsonObject?> Owned()
        {
            var row = await LoadAsync(id, token);
            return Text(row?["principalId"]) == who.Id ? row : null;
        }
        var missing = Error(404, "checkout_session_not_found", $"No checkout session '{id}'");
        if (action == "get") return await Owned() is JsonObject own ? Ok(own) : missing;
        string key = "acp:v2:idem:" + Arguments.HashArguments(new JsonArray(who.Id, action, id)) + ":" + PaymentsEngine.Encode(idem);
        string digest;
        try { digest = Arguments.HashArguments(body); }
        catch (Exception ex) when (ex is JsonException or ArgumentException or InvalidOperationException or InvalidDataException)
        {
            return Error(400, "invalid_json", "Expected a JSON body with representable numbers.");
        }
        Reply Replay(JsonNode? prior)
        {
            if (prior is not JsonObject r || (bool?)r["processing"] == true) return Busy();
            if (Text(r["requestHash"]) != digest) return Error(422, "idempotency_conflict", "Idempotency-Key has already been used with a different request body");
            var h = Copy(r["headers"]); h["Idempotent-Replayed"] = "true";
            return new((int)r["status"]!, Copy(r["body"]), Headers: h);
        }
        if (await store.GetAsync(key, token) is { } existing && !PaymentLease.Reclaimable(existing)) return Replay(existing);
        var marker = new JsonObject { ["processing"] = true, ["requestHash"] = digest, ["at"] = Now.ToUnixTimeMilliseconds() };
        await using var request = await PaymentLease.AcquireAsync(store, key, ClaimTtl, token, RenewEvery, marker);
        if (request == null)
        {
            var latest = await store.GetAsync(key, token);
            return latest != null && !PaymentLease.Reclaimable(latest) ? Replay(latest) : Busy();
        }
        if (action != "create" && await Owned() == null) return missing;
        await using var lease = action == "create" ? null : await PaymentLease.AcquireAsync(store,
            "acp:mutation:" + id, ClaimTtl, token, RenewEvery, new JsonObject { ["active"] = true });
        if (action != "create" && lease == null)
            return Error(409, "payment_in_progress", "Another operation on this checkout is in progress");
        try
        {
            var rec = action == "create" ? null : await Owned();
            if (rec == null && action != "create") return missing;
            var mutation = new Mutation(store, request, lease, rec, AgentGateway.Logger(ctx));
            var result = rec == null
                ? await Create(who.Id, body, idem, req.Headers["Request-Id"].ToString(), mutation, token)
                : await Change(g, who, action, rec, body, mutation, token);
            if (result.Cache)
            {
                var saved = new JsonObject
                {
                    ["requestHash"] = digest,
                    ["status"] = result.Status,
                    ["body"] = result.Body.DeepClone(),
                    ["headers"] = result.Headers?.DeepClone() ?? new JsonObject(),
                    ["createdAt"] = Now.ToUnixTimeMilliseconds()
                };
                if (rec != null) saved["revision"] = (int)rec["revision"]!;
                await request.CommitAsync(saved, IdempotencyTtl);
            }
            return result;
        }
        catch (SessionTooLargeException)
        {
            return Error(400, "invalid_checkout", "The serialized checkout exceeds 1 MiB.");
        }
        catch (PaymentBusyException)
        {
            return Error(409, "payment_in_progress", "Checkout ownership changed. Retry with the same key.");
        }
    }

    /// <summary>Mount authenticated create, get, edit, cancel and complete endpoints at startup.</summary>
    public AcpSurface Mount(AgentGateway gateway, string prefix = "/checkout_sessions")
    {
        engine.CheckSandbox(gateway);
        if (merchant is SandboxAcpMerchant && !gateway.AllowsSandbox)
            throw new InvalidOperationException("Sandbox checkout requires a loopback host or AGENTGATE_ALLOW_SANDBOX=1.");
        if (RequireAp2 && engine.Ap2 is null) throw new ArgumentException("The payment engine needs an AP2 verifier");
        if (SessionTtl <= TimeSpan.Zero || IdempotencyTtl <= TimeSpan.Zero) throw new ArgumentException("Invalid retention");
        _ = Format;
        async Task Handler(HttpContext ctx, Principal who)
        {
            ctx.Response.Headers.CacheControl = "private, no-store";
            var r = await Dispatch(gateway, ctx, who, prefix);
            if (r.Headers is not null) foreach (var (key, value) in r.Headers) ctx.Response.Headers[key] = Text(value);
            await AgentGateway.JsonAsync(ctx, r.Body, r.Status);
        }
        gateway.Route("POST", prefix, Handler, authenticated: true);
        gateway.Route("GET", prefix + "/*", Handler, authenticated: true);
        gateway.Route("POST", prefix + "/*", Handler, authenticated: true);
        return this;
    }
}

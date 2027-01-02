using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;

namespace AgentGate.Connect.Payments;

/// <summary>A quote refusal whose message is safe to show a shopper over HTTP or MCP.
/// Never include internal details, credentials or private customer data.</summary>
public sealed class InvalidQuoteException(string message) : ArgumentException(message);

/// <summary>Host-controlled, authoritative item prices. Use <see cref="InvalidQuoteException"/>
/// for an expected customer-facing refusal. Other pricing errors stay private.</summary>
public interface IPriceResolver
{
    /// <summary>Exact total for this quantity in minor units. Must equal the
    /// price of one unit multiplied by quantity. Use host-priced engine terms
    /// directly for quantity discounts and other nonlinear costs.</summary>
    ValueTask<Money> PriceAsync(string item, int quantity, CancellationToken token);
    /// <summary>Stable price-list revision.</summary>
    ValueTask<string> RevisionAsync(CancellationToken token);
}
/// <summary>Fixed prices for sandbox and immutable catalogs.</summary>
public sealed class CatalogPrice(IReadOnlyDictionary<string, Money> entries, string revision = "1") : IPriceResolver
{
    /// <inheritdoc/>
    public ValueTask<Money> PriceAsync(string item, int quantity, CancellationToken token)
    {
        if (!entries.TryGetValue(item, out var m)) throw new InvalidQuoteException("Unknown item");
        if (quantity > 0 && m.Minor > Money.MaxMinor / quantity)
            throw new InvalidQuoteException("Amount exceeds maximum");
        return ValueTask.FromResult(new Money(checked(m.Minor * quantity), m.Format));
    }
    /// <inheritdoc/>
    public ValueTask<string> RevisionAsync(CancellationToken token) => ValueTask.FromResult(revision);
}

/// <summary>Mount scoped HTTP checkout and optional MCP payments on an existing public gateway.</summary>
public sealed class PaymentsSurface(PaymentsEngine engine, string merchant, IPriceResolver price)
{
    /// <summary>The same quote is used before payment over HTTP and MCP.</summary>
    public async ValueTask<(Money Unit, Money Total, string Revision)> QuoteAsync(string item, int quantity, CancellationToken token = default)
    {
        if (quantity is < 1 or > 1000) throw new InvalidQuoteException("quantity must be an integer 1-1000");
        var unit = await price.PriceAsync(item, 1, token);
        var total = await price.PriceAsync(item, quantity, token);
        if (unit.Minor * quantity != total.Minor || unit.Format != total.Format)
            throw new InvalidQuoteException("price resolver returned a total that is not unit x quantity (no rounding allowed)");
        return (unit, total, await price.RevisionAsync(token));
    }
    private static string? Text(JsonNode? node) => node is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
    private static Task Bad(HttpContext ctx, string message, int status = 400) => AgentGateway.JsonAsync(ctx, new JsonObject { ["error"] = message }, status);
    // ExposeErrors can be enabled for the rest of the gateway. A pricing
    // callback must explicitly opt into a shopper-visible error either way.
    private static string QuoteMessage(Exception error, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        return error is InvalidQuoteException ? error.Message : "Unable to calculate the price";
    }
    private static Task QuoteError(HttpContext ctx, Exception error) =>
        Bad(ctx, QuoteMessage(error, ctx.RequestAborted), error is InvalidQuoteException ? 400 : 500);
    private static JsonObject Visible(JsonObject receipt)
    {
        var v = receipt.DeepClone().AsObject();
        v.Remove("principalId");
        return v;
    }
    private static JsonObject PublicOutcome(JsonObject result)
    {
        var visible = result.DeepClone().AsObject();
        if (visible["receipt"] is JsonObject r) r.Remove("principalId");
        return visible;
    }

    private async ValueTask<JsonObject> Resolve(JsonObject body, string? mcpName, CancellationToken token)
    {
        var item = Text(body["item"]);
        var key = Text(body["idempotencyKey"]);
        if (string.IsNullOrWhiteSpace(item) || string.IsNullOrWhiteSpace(key)) throw new InvalidQuoteException("item and idempotencyKey are required");
        if (!PaymentsEngine.ValidKey(key)) throw new InvalidQuoteException("idempotencyKey must be at most 255 characters");
        var method = mcpName == null ? Text(body["method"]) : null;
        if (mcpName == null && body.ContainsKey("method"))
        {
            if (string.IsNullOrWhiteSpace(method)) throw new InvalidQuoteException("Invalid payment method");
            _ = engine.Method(method);
        }
        int n = 1;
        if (body["quantity"] != null)
        {
            if (!JsonNumber.SafeInteger(body["quantity"], out var number) || number is < 1 or > 1000)
                throw new InvalidQuoteException("quantity must be an integer 1-1000");
            n = (int)number;
        }
        var quote = await QuoteAsync(item, n, token);
        if (quote.Total.Minor == 0) throw new InvalidQuoteException("Amount must be greater than zero");
        return new JsonObject
        {
            ["action"] = "checkout:pay",
            ["merchant"] = merchant,
            ["items"] = new JsonArray(new JsonObject
            {
                ["id"] = item,
                ["quantity"] = n,
                ["unit"] = quote.Unit.ToJson()
            }),
            ["total"] = quote.Total.ToJson(),
            ["idempotencyKey"] = key,
            ["tool"] = mcpName ?? "payments__pay",
            ["description"] = mcpName == null ? $"{n} x {item}" : null,
            ["method"] = method
        };
    }

    private static JsonObject ToolMessage(string text, JsonObject? receipt = null)
    {
        var response = new JsonObject { ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = text }) };
        if (receipt == null) response["isError"] = true;
        else response["_meta"] = new JsonObject { ["org.paymentauth/receipt"] = Visible(receipt) };
        return response;
    }
    private static JsonObject Present(JsonObject result)
    {
        switch ((string?)result["result"])
        {
            case "paid":
            case "already-paid":
                var r = result["receipt"]!.AsObject();
                var total = Money.Read(r["total"]);
                string verb = (string?)result["result"] == "paid" ? "Paid" : "Already paid";
                return ToolMessage($"{verb}: {total} to {r["payee"]}. Receipt {r["supportReference"]}.", r);
            case "needs-approval":
                return ToolMessage($"Approval required: {result["approvalUrl"]} (then retry with the same idempotencyKey). Fingerprint {((string)result["fingerprint"]!)[..16]}.");
            case "needs-reconcile": return ToolMessage($"Outcome unknown for {result["operationId"]}: reconcile before paying again.");
            case "declined": return ToolMessage("Not paid: " + result["note"]);
            default: return ToolMessage("Payment failed: " + result["note"]);
        }
    }

    /// <summary>Register once at startup. Pass null for mcpTool to disable the MCP payment tool.</summary>
    public PaymentsSurface Mount(AgentGateway gateway, string? mcpTool = "payments__pay")
    {
        engine.CheckSandbox(gateway);
        void Route(string method, string path, string action, Func<HttpContext, Principal, JsonObject, Task> run)
        {
            gateway.Route(method, "/payments/" + path, async (ctx, who) =>
            {
                ctx.Response.Headers.CacheControl = "private, no-store";
                try { PaymentRules.Require(who.Scopes, action); }
                catch (UnauthorizedAccessException ex) { await Bad(ctx, ex.Message, 403); return; }
                var body = new JsonObject();
                if (method == "POST")
                {
                    try
                    {
                        var node = await AgentGateway.ReadJsonAsync(ctx.Request.Body, ctx.RequestAborted);
                        if (node is JsonObject map) body = map;
                    }
                    catch (JsonException) { await Bad(ctx, "Expected a JSON body"); return; }
                }
                await run(ctx, who, body);
            }, authenticated: true);
        }
        Route("GET", "quote", "quote", async (ctx, _, _) =>
        {
            var item = ctx.Request.Query["item"].FirstOrDefault();
            if (string.IsNullOrEmpty(item)) { await Bad(ctx, "item is required"); return; }
            if (!int.TryParse(ctx.Request.Query["quantity"].FirstOrDefault() ?? "1", NumberStyles.Integer, CultureInfo.InvariantCulture, out int n))
            { await Bad(ctx, "quantity must be an integer 1-1000"); return; }
            (Money Unit, Money Total, string Revision) quote;
            try { quote = await QuoteAsync(item, n, ctx.RequestAborted); }
            catch (Exception ex) { await QuoteError(ctx, ex); return; }
            await AgentGateway.JsonAsync(ctx, new JsonObject
            {
                ["item"] = item,
                ["quantity"] = n,
                ["action"] = "preview",
                ["unit"] = quote.Unit.ToJson(),
                ["total"] = quote.Total.ToJson(),
                ["revision"] = quote.Revision
            });
        });
        Route("POST", "pay", "pay", async (ctx, who, body) =>
        {
            JsonObject request;
            try { request = await Resolve(body, null, ctx.RequestAborted); }
            catch (Exception ex) { await QuoteError(ctx, ex); return; }
            var result = await engine.PayAsync(who, request, ctx.RequestAborted);
            int status = (string?)result["result"] switch { "paid" or "already-paid" => 200, "needs-approval" => 202, "needs-reconcile" => 409, "declined" => 403, _ => 502 };
            gateway.Emit(new JsonObject { ["type"] = "tool_call", ["tool"] = "payments__pay", ["agent"] = who.Name, ["ok"] = status == 200 });
            await AgentGateway.JsonAsync(ctx, PublicOutcome(result), status);
        });
        Route("GET", "receipts/*", "read", async (ctx, who, _) =>
        {
            var prefix = gateway.Path("/payments/receipts/");
            var path = ctx.Features.Get<IHttpRequestFeature>()?.RawTarget?.Split('?')[0];
            // Request.Path is already decoded. Only RawTarget requires unescaping.
            bool encoded = !string.IsNullOrEmpty(path);
            if (!encoded) path = AgentGateway.RequestPath(ctx.Request);
            int at = path!.IndexOf(prefix, StringComparison.Ordinal);
            var id = at < 0 ? "" : path[(at + prefix.Length)..].TrimStart('/');
            if (encoded) id = Uri.UnescapeDataString(id);
            if (id.Length == 0) { await Bad(ctx, "operationId is required"); return; }
            var row = await engine.Journal.GetAsync(id, token: ctx.RequestAborted);
            var receipt = await engine.ReceiptAsync(id, ctx.RequestAborted);
            if (((string?)row?["principalId"] ?? (string?)receipt?["principalId"]) != who.Id)
            { await Bad(ctx, "This receipt belongs to another user", 403); return; }
            if (receipt == null) { await Bad(ctx, "No receipt for that operation", 404); return; }
            await AgentGateway.JsonAsync(ctx, Visible(receipt));
        });
        Route("POST", "reconcile", "read", async (ctx, who, body) =>
        {
            var id = Text(body["operationId"]);
            if (string.IsNullOrWhiteSpace(id)) { await Bad(ctx, "operationId is required"); return; }
            var row = await engine.Journal.GetAsync(id, token: ctx.RequestAborted);
            if (row == null) { await Bad(ctx, "Unknown operation", 404); return; }
            if ((string?)row["principalId"] != who.Id) { await Bad(ctx, "This operation belongs to another user", 403); return; }
            var result = await engine.ReconcileAsync(id, ctx.RequestAborted);
            await AgentGateway.JsonAsync(ctx, PublicOutcome(result), (string?)result["result"] == "still-unknown" ? 202 : 200);
        });
        if (mcpTool != null)
        {
            var schema = JsonNode.Parse("""{"type":"object","properties":{"item":{"type":"string"},"quantity":{"type":"number"},"idempotencyKey":{"type":"string","maxLength":255}},"required":["item","idempotencyKey"]}""")!.AsObject();
            gateway.Tool(new(mcpTool, "Pay for one item through the gateway payment engine (same policy, approval, budget and journal as the HTTP endpoint).", schema,
                async (args, call) =>
                {
                    try { PaymentRules.Require(call.Principal.Scopes, "pay"); }
                    catch (UnauthorizedAccessException ex) { return ToolMessage(ex.Message); }
                    JsonObject request;
                    try { request = await Resolve(args, mcpTool, call.Cancellation); }
                    catch (Exception ex) { return ToolMessage(QuoteMessage(ex, call.Cancellation)); }
                    return Present(await engine.PayAsync(call.Principal, request, call.Cancellation));
                }, Scopes: ["payments:pay"]));
        }
        return this;
    }
}

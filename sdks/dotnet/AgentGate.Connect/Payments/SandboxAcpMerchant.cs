using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

/// <summary>Sandbox product with a fixed price in minor units.</summary>
public sealed record SandboxAcpProduct(string Name, Money Price);

/// <summary>In-memory development merchant. Never accepts real credentials or issues real orders.</summary>
public sealed class SandboxAcpMerchant : AcpMerchantHost
{
    private readonly object sync = new();
    private readonly Dictionary<string, (string Principal, string? Session)> tokens = [];
    private readonly Dictionary<string, JsonObject> orders = [];
    private readonly Dictionary<string, SandboxAcpProduct> catalog;
    private readonly long shipping;

    /// <summary>Configure an isolated sandbox catalog. A test secret never enables simulated payments.</summary>
    public SandboxAcpMerchant(IReadOnlyDictionary<string, SandboxAcpProduct> catalog, string name = "AgentGate Sandbox Merchant",
        string currency = "USD", Money? shipping = null, string? tokenSecret = null) : base(name, currency)
    {
        if (SandboxAccess.ExplicitProduction && !SandboxAccess.OptIn)
            throw new ArgumentException("Explicit opt-in is required for simulated checkouts.");
        var format = MoneyFormat.Iso4217(currency);
        if (catalog.Values.Any(x => x.Price.Format != format) || shipping is not null && shipping.Format != format)
            throw new ArgumentException("Expected one ISO 4217 currency and its standard precision");
        this.shipping = shipping?.Minor ?? 0;
        this.catalog = new(catalog, StringComparer.Ordinal);
    }
    /// <summary>Optional checkout signer. Use test keys only.</summary>
    public Func<JsonObject, CancellationToken, ValueTask<string?>>? SignCheckout { get; init; }
    /// <inheritdoc/>
    public override ValueTask<string?> SignCheckoutAsync(JsonObject terms, CancellationToken token) =>
        SignCheckout is null ? base.SignCheckoutAsync(terms, token) : SignCheckout(terms, token);
    /// <inheritdoc/>
    public override ValueTask<AcpPricedItem[]> LineItemsAsync(AcpItem[] items, CancellationToken token) =>
        ValueTask.FromResult(items.Select(i => new AcpPricedItem(i.Id, i.Quantity, catalog[i.Id].Price.Minor, catalog[i.Id].Name)).ToArray());
    /// <inheritdoc/>
    public override ValueTask<AcpTotals> TotalsAsync(AcpPricedItem[] items, CancellationToken token)
    {
        long subtotal = items.Sum(i => checked(i.UnitAmount * i.Quantity));
        return ValueTask.FromResult(new AcpTotals(Currency, subtotal, checked(subtotal + shipping), Shipping: shipping));
    }
    /// <inheritdoc/>
    public override JsonArray Handlers() => [new JsonObject{
       ["id"]="sandbox_token",["name"]="dev.agentgate.sandbox.token",["version"]=AcpSurface.Snapshot,
       ["spec"]="https://agentgate.dev/specs/sandbox-token",["requires_delegate_payment"]=false,
       ["requires_pci_compliance"]=false,["psp"]="agentgate-sandbox",
       ["config_schema"]="https://agentgate.dev/schemas/sandbox-config.json",
       ["instrument_schemas"]=new JsonArray("https://agentgate.dev/schemas/sandbox-instrument.json"),
       ["config"]=new JsonObject{["mode"]="test"}}];
    /// <inheritdoc/>
    public override JsonArray FulfillmentOptions() => [new JsonObject{
        ["type"]="digital",["id"]="digital",["title"]="Digital delivery",
        ["totals"]=new JsonArray(AcpSurface.Line("fulfillment","Digital delivery",0))}];
    /// <summary>Issue a one-use test token. Bind to a checkout whenever possible.</summary>
    public string IssueToken(string principalId, string? sessionId = null)
    {
        string key = "spt_sbx_" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
        lock (sync) tokens[key] = (principalId, sessionId);
        return key;
    }
    private void Validate(AcpTokenInput input)
    {
        if (!SandboxAccess.Allowed) throw new InvalidOperationException("Simulated checkouts disabled.");
        if (input.HandlerId != "sandbox_token" || !tokens.TryGetValue(input.Token, out var entry) || entry.Principal != input.PrincipalId ||
            entry.Session is not null && entry.Session != (string?)input.Session["id"])
            throw new ArgumentException("Invalid sandbox token");
    }
    /// <inheritdoc/>
    public override ValueTask ValidateTokenAsync(AcpTokenInput input, CancellationToken token)
    {
        lock (sync) Validate(input);
        return ValueTask.CompletedTask;
    }
    /// <inheritdoc/>
    public override ValueTask<string> RedeemTokenAsync(AcpTokenInput input, CancellationToken token)
    {
        lock (sync)
        {
            Validate(input);
            tokens.Remove(input.Token);
            return ValueTask.FromResult("tok_ref_" + Guid.NewGuid().ToString("N"));
        }
    }
    /// <inheritdoc/>
    public override ValueTask<JsonObject> CreateOrderAsync(JsonObject session, string reference, string operationId, CancellationToken token)
    {
        if (!SandboxAccess.Allowed) throw new InvalidOperationException("Simulated checkouts disabled.");
        lock (sync)
        {
            if (orders.Values.FirstOrDefault(o => (string?)o["checkout_session_id"] == (string?)session["id"]) is JsonObject found)
                return ValueTask.FromResult(found.DeepClone().AsObject());
            int n = orders.Count + 1;
            string id = $"ord_{n}";
            JsonArray lines = [];
            foreach (var l in session["line_items"]!.AsArray().OfType<JsonObject>())
            {
                int q = (int)l["quantity"]!;
                lines.Add(new JsonObject
                {
                    ["id"] = (string?)l["id"],
                    ["title"] = (string?)l["name"] ?? (string?)l["id"],
                    ["quantity"] = new JsonObject { ["ordered"] = q, ["current"] = q }
                });
            }
            var order = new JsonObject
            {
                ["id"] = id,
                ["checkout_session_id"] = (string?)session["id"],
                ["permalink_url"] = "https://sandbox.example/orders/" + id,
                ["order_number"] = $"{1000 + n}",
                ["status"] = "confirmed",
                ["line_items"] = lines,
                ["totals"] = session["totals"]!.DeepClone()
            };
            orders[id] = order;
            return ValueTask.FromResult(order.DeepClone().AsObject());
        }
    }
    /// <inheritdoc/>
    public override ValueTask<JsonObject?> GetOrderAsync(string id, CancellationToken token = default)
    {
        lock (sync) return ValueTask.FromResult(orders.GetValueOrDefault(id)?.DeepClone().AsObject());
    }
}

using AgentGate.Connect;
using AgentGate.Connect.Payments;
using System.Diagnostics;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private sealed class OrderShop(string currency = "USD") : AcpMerchantHost("Shop", currency)
    {
        public int Redemptions, Checks, Orders, OrderInterruptions;
        public Money? Amount;
        public JsonObject? Last;
        public bool EmptyMapper;
        public override JsonArray Handlers() => [new JsonObject { ["id"] = "sandbox_token" }];
        public override JsonArray FulfillmentOptions() =>
            [new JsonObject { ["id"] = "slow", ["type"] = "shipping" }, new JsonObject { ["id"] = "fast", ["type"] = "shipping" }];
        public override ValueTask<AcpPricedItem[]> LineItemsAsync(AcpItem[] items, CancellationToken token) =>
            ValueTask.FromResult(items.Select(i => new AcpPricedItem(i.Id, i.Quantity, 250)).ToArray());
        public override ValueTask<AcpTotals> TotalsAsync(AcpPricedItem[] items, CancellationToken token) =>
            throw new Exception("A selection was not passed to the merchant.");
        public override ValueTask<AcpTotals> TotalsAsync(AcpPricedItem[] items, JsonArray selected, CancellationToken token)
        {
            var subtotal = items.Sum(line => line.Quantity * line.UnitAmount);
            int shipping = selected.Count == 0 || (string?)selected[0]?["shipping"]?["option_id"] == "slow" ? 0 : 75;
            return ValueTask.FromResult(new AcpTotals(Currency, subtotal, subtotal + shipping, Shipping: shipping));
        }
        public override ValueTask<string?> SignCheckoutAsync(JsonObject terms, CancellationToken token) =>
            ValueTask.FromResult<string?>($"test-{terms["id"]}-{terms["revision"]}");
        public override ValueTask ValidateTokenAsync(AcpTokenInput input, CancellationToken token)
        {
            Checks++;
            Require(input.Token == "local-test-credential", "Wrong credential");
            Amount = input.Amount;
            return ValueTask.CompletedTask;
        }
        public override ValueTask<string> RedeemTokenAsync(AcpTokenInput input, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Redemptions++;
            return ValueTask.FromResult("opaque-reference");
        }
        public override ValueTask<JsonObject> CreateOrderAsync(JsonObject session, string reference, string operationId, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            if (OrderInterruptions-- > 0) throw new TaskCanceledException("fixture callback timed out local-test-credential");
            Last = session;
            Orders++;
            return ValueTask.FromResult(new JsonObject { ["id"] = "order_" + operationId });
        }
    }

    private sealed class ExpiringConsent : IPaymentConsentVerifier
    {
        public string MerchantId => "shop";
        public bool Expired;
        public int Checks;
        public ValueTask<JsonObject> VerifyPairAsync(JsonObject mandates, Money total, JsonArray items, CancellationToken token)
        {
            Checks++;
            if (Expired) throw new ArgumentException("Mandate expired");
            return ValueTask.FromResult(new JsonObject { ["checkoutHash"] = HashUtf8((string)mandates["checkoutJwt"]!) });
        }
    }

    private const string Cart = """{"line_items":[{"id":"tea","quantity":2}]}""";
    private const string Credential = """
        {"payment_data":{"handler_id":"sandbox_token","instrument":{"type":"card","credential":{"type":"sandbox","token":"local-test-credential"}}},
         "buyer":{"name":"Example"},"mandates":{"checkout":"sample","payment":"sample"}}
        """;
    private static AgentGateway CheckoutGateway(IStateStore store, PaymentsEngine engine, OrderShop shop, TimeProvider? time = null)
    {
        var gateway = new AgentGateway(new("Shop", Site,
            Verify: (_, _) => ValueTask.FromResult<Principal?>(Shopper), MaxBodyBytes: 2 << 20));
        new AcpSurface(engine, shop, store)
        {
            Clock = time ?? TimeProvider.System, SessionTtl = TimeSpan.FromMinutes(5),
            Method = _ => shop.EmptyMapper ? null : engine.Method().Capabilities.Name
        }.Mount(gateway);
        return gateway;
    }

    private static async Task<JsonObject> Checkout(AgentGateway gateway, string tail, string? content, int expected,
        string? key = null, CancellationToken token = default)
    {
        var http = Context("/checkout_sessions" + tail, content);
        http.Request.Headers.Authorization = "Bearer shopper";
        http.Request.Headers["API-Version"] = AcpSurface.Snapshot;
        http.Request.Headers["Idempotency-Key"] = key ?? Guid.NewGuid().ToString();
        http.RequestAborted = token;
        await gateway.HandleAsync(http);
        if (token.IsCancellationRequested) return new();
        Require(http.Response.StatusCode == expected, "ACP HTTP " + http.Response.StatusCode + " instead of " + expected +
            " on " + tail + " " + new string(Raw(http).Take(300).ToArray()));
        Require(!Raw(http).Contains("local-test-credential"), "Customer credential in reply");
        return Json(http).AsObject();
    }

    public static async Task CheckoutChecks()
    {
        await CheckoutInput();
        await RecoverOrder();
        await CheckoutRecovery();
        await InterruptedCheckout();
        Console.WriteLine("PASS checkout recovery, delivery prices, cart limits, approval failures and disconnected payments.");
    }

    private static async Task CheckoutInput()
    {
        using var store = new ProbeStore();
        var shop = new OrderShop("JPY");
        var method = new SandboxMethod(allowInProduction: true);
        var engine = new PaymentsEngine(store, [method]);
        var gateway = CheckoutGateway(store, engine, shop);
        foreach (var malformed in new[] { """{"x":"\ud800"}""", """{"x":9007199254740993}""", """{"x":1e999}""" })
            Require((string?)(await Checkout(gateway, "", malformed, 400))["code"] == "invalid_json", "Invalid checkout JSON");
        var huge = ParseObject(Cart);
        huge["metadata"] = new string('a', 1 << 20);
        await Checkout(gateway, "", huge.ToJsonString(), 400);
        var many = new JsonArray();
        for (int i = 0; i < 501; i++) many.Add(new JsonObject { ["id"] = "i_" + i, ["quantity"] = 1 });
        await Checkout(gateway, "", new JsonObject { ["line_items"] = many }.ToJsonString(), 400);
        Require((await store.ListAsync("acp:session:")).Length == 0, "Oversized checkout persisted");
        var session = await Checkout(gateway, "", Cart, 201);
        string path = "/" + session["id"];
        var choice = """{"selected_fulfillment_options":[{"type":"shipping","shipping":{"option_id":"fast","item_ids":["tea"]}}]}""";
        foreach (var bad in new[] { choice.Replace("fast", "missing"), choice.Replace("tea", "bread"),
            choice.Replace("shipping", "pickup"), choice.Replace("\"tea\"", "\"tea\",\"tea\""),
            """{"selected_fulfillment_options":["fast","fast"]}""" })
            await Checkout(gateway, path, bad, 400);
        var edited = await Checkout(gateway, path, choice, 200);
        Require((long?)edited["totals"]?[3]?["amount"] == 575 &&
            (string?)edited["ap2_checkout_jwt"] != (string?)session["ap2_checkout_jwt"], "No delivery repricing");
        var conflicting = ParseObject(Credential);
        conflicting["payment_data"]!["token"] = "other";
        await Checkout(gateway, path + "/complete", conflicting.ToJsonString(), 400);
        shop.EmptyMapper = true;
        await Checkout(gateway, path + "/complete", Credential, 400);
        Require(shop.Checks == 0 && method.Dispatches.Length == 0, "Unmapped payment used a default handler");
        shop.EmptyMapper = false;
        var paid = await Checkout(gateway, path + "/complete", Credential, 200);
        Require(shop.Amount == new Money(575, new("JPY", 0)) && method.Dispatches.Single().Amount == shop.Amount &&
            (string?)paid["buyer"]?["name"] == "Example" && (string?)shop.Last?["buyer"]?["name"] == "Example", "Buyer or currency lost");
        try { _ = CheckoutGateway(store, engine, new OrderShop("ZZZ")); throw new Exception("Invalid currency"); }
        catch (ArgumentException) { }
    }

    private static async Task RecoverOrder()
    {
        var time = new ManualClock();
        using var store = new ProbeStore(time);
        var shop = new OrderShop { OrderInterruptions = 1 };
        var method = new SandboxMethod(allowInProduction: true);
        var consent = new ExpiringConsent();
        var engine = new PaymentsEngine(store, [method]) { Ap2 = consent };
        var gateway = CheckoutGateway(store, engine, shop, time);
        var session = await Checkout(gateway, "", Cart, 201);
        string path = "/" + session["id"];
        using var logs = new StringWriter();
        using var listener = new TextWriterTraceListener(logs);
        Trace.Listeners.Add(listener);
        try
        {
            var failed = await Checkout(gateway, path + "/complete", Credential, 500, "order");
            Require((string?)failed["code"] == "order_failed" && !failed.ToJsonString().Contains("fixture"), "Order failure hidden");
        }
        finally { Trace.Listeners.Remove(listener); }
        listener.Flush();
        Require(logs.ToString().Contains("fixture callback timed out") && logs.ToString().Contains(path[1..]) &&
            !logs.ToString().Contains("local-test-credential"), "Missing or unsafe order diagnostic");
        var active = await Checkout(gateway, path, null, 200);
        Require((string?)active["status"] == "complete_in_progress" && active["messages"]!.ToJsonString().Contains("Payment succeeded"),
            "Interrupted order lost the payment message");
        time.Advance(TimeSpan.FromMinutes(12));
        consent.Expired = true;
        var finished = await Checkout(gateway, path + "/complete", Credential, 200, "order");
        Require((string?)finished["status"] == "completed" && shop.Redemptions == 1 && shop.Orders == 1 &&
            method.Captures == 1 && consent.Checks == 1, "Retry rechecked expired consent or charged again");
    }

    private static async Task CheckoutRecovery()
    {
        using var store = new ProbeStore();
        var method = new SandboxMethod(["fail-before", "ok", "commit-then-drop"], allowInProduction: true);
        var engine = new PaymentsEngine(store, [method]);
        var shop = new OrderShop();
        var gateway = CheckoutGateway(store, engine, shop);
        string path = "/" + (await Checkout(gateway, "", Cart, 201))["id"];
        await Checkout(gateway, path + "/complete", Credential, 502);
        await Checkout(gateway, path + "/complete", Credential, 200);
        Require(method.Dispatches.Length == 2 && method.Dispatches[0].IdempotencyKey != method.Dispatches[1].IdempotencyKey &&
            method.Captures == 1, "Definitive refusal blocked a fresh attempt");
        path = "/" + (await Checkout(gateway, "", Cart, 201))["id"];
        var unknown = await Checkout(gateway, path + "/complete", Credential, 409);
        await Checkout(gateway, path + "/complete", Credential, 409);
        Require(!unknown.ContainsKey("operation_id") && !unknown.ContainsKey("operationId") && method.Captures == 2 &&
            method.Dispatches.Length == 3 && shop.Orders == 1, "An unknown capture was retried or leaked non-schema fields");

        var refundable = new TestPayment
        {
            Dispatch = (_, _) => ValueTask.FromResult(new DispatchResult(true, "ref", "captured")),
            ReadStatus = _ => ValueTask.FromResult(new PaymentEvidence("refunded", TeaPrice))
        };
        var seller = new OrderShop { OrderInterruptions = 1 };
        engine = new PaymentsEngine(store, [refundable]);
        gateway = CheckoutGateway(store, engine, seller);
        path = "/" + (await Checkout(gateway, "", Cart, 201))["id"];
        await Checkout(gateway, path + "/complete", Credential, 500);
        var record = (await store.GetAsync("acp:session:" + path[1..]))!;
        var id = (await store.ListAsync("payments:engine:terms:")).Single(k => k.Contains(path[1..]))["payments:engine:terms:".Length..];
        await engine.ReconcileAsync(id);
        var response = await Checkout(gateway, path + "/complete", Credential, 409);
        Require(record["redemption"] != null && (string?)response["code"] == "payment_refunded" &&
            seller.Orders == 0 && refundable.Count == 1, "A refunded payment produced an order");
    }

    private static async Task InterruptedCheckout()
    {
        var time = new ManualClock();
        using var store = new ProbeStore(time);
        using var abort = new CancellationTokenSource();
        var shop = new OrderShop();
        var method = new TestPayment
        {
            Dispatch = (_, independent) =>
            {
                abort.Cancel();
                independent.ThrowIfCancellationRequested();
                return ValueTask.FromResult(new DispatchResult(true, "ref", "captured"));
            }
        };
        var gateway = CheckoutGateway(store, new PaymentsEngine(store, [method]), shop, time);
        string path = "/" + (await Checkout(gateway, "", Cart, 201))["id"];
        var lockKey = "acp:mutation:" + path[1..];
        // Simulate a worker that died before releasing either claim.
        var scope = Arguments.HashArguments(new JsonArray("shopper", "update", path[1..]));
        await store.SetAsync("acp:v2:idem:" + scope + ":new", new JsonObject { ["processing"] = true }, TimeSpan.FromSeconds(30));
        await store.SetAsync(lockKey, new JsonObject { ["active"] = true }, TimeSpan.FromSeconds(30));
        await Checkout(gateway, path, "{}", 409, "new");
        time.Advance(TimeSpan.FromSeconds(31));
        var releases = 0;
        store.Before = (op, key, value) =>
        {
            if (op == "cas" && key == lockKey && (string?)value?["status"] == "released" && releases++ == 0)
                throw new IOException("first release failed");
        };
        await Checkout(gateway, path, "{}", 200, "new");
        Require(releases == 2, "Session release did not retry");
        store.Before = (op, key, value) =>
        {
            if (op != "set" || !key.StartsWith("payments:engine:terms:")) return;
            store.Before = null;
            throw new IOException("Before dispatch");
        };
        await Checkout(gateway, path + "/complete", Credential, 502);
        Require((string?)(await Checkout(gateway, path, "{}", 200))["status"] == "ready_for_payment" && method.Count == 0,
            "Failure before dispatch blocked checkout changes");
        store.After = (op, key, _) =>
        {
            if (op != "set" || !key.StartsWith("payments:engine:terms:")) return;
            store.After = null;
            store.SetAsync(lockKey, new JsonObject { ["active"] = true, ["owner"] = "successor" }, TimeSpan.FromSeconds(30))
                .GetAwaiter().GetResult();
        };
        await Checkout(gateway, path + "/complete", Credential, 409);
        Require(method.Count == 0 && (string?)(await store.GetAsync(lockKey))?["owner"] == "successor",
            "A stale checkout worker charged the provider or deleted another worker's lease");
        time.Advance(TimeSpan.FromSeconds(31));
        try { await Checkout(gateway, path + "/complete", Credential, 200, "finish", abort.Token); }
        catch (OperationCanceledException) when (abort.IsCancellationRequested) { }
        var result = await Checkout(gateway, path, null, 200);
        Require((string?)result["status"] == "completed" && method.Count == 1 && shop.Orders == 1 &&
            shop.Redemptions == 1, "Disconnect abandoned a confirmed order");
        await Checkout(gateway, path + "/complete", Credential, 200, "finish");
        Require(method.Count == 1 && shop.Orders == 1 && shop.Redemptions == 1, "Retry duplicated the order");
    }
}

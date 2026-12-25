using AgentGate.Connect;
using AgentGate.Connect.Payments;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    // Local fixtures with distinct, disposable .NET keys. The tools never
    // contact a wallet, certificate endpoint or payment processor.
    private sealed class MandateSigner : IDisposable
    {
        private readonly ECDsa key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        public JsonObject Jwk(bool signing = false)
        {
            var data = key.ExportParameters(signing);
            var jwk = new JsonObject
            {
                ["kty"] = "EC", ["crv"] = "P-256", ["alg"] = "ES256",
                ["x"] = Base64Url(data.Q.X!), ["y"] = Base64Url(data.Q.Y!)
            };
            if (signing) jwk["d"] = Base64Url(data.D!);
            return jwk;
        }
        public string Jwt(JsonObject claims, string type = "JWT")
        {
            var header = new JsonObject { ["typ"] = type, ["alg"] = "ES256" };
            var encoded = Base64Url(Encoding.UTF8.GetBytes(header.ToJsonString())) + "." +
                Base64Url(Encoding.UTF8.GetBytes(claims.ToJsonString()));
            return encoded + "." + Base64Url(key.SignData(Encoding.ASCII.GetBytes(encoded), HashAlgorithmName.SHA256));
        }
        public string Present(JsonObject claims)
        {
            var data = claims.DeepClone().AsObject();
            data["iat"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            data["exp"] = DateTimeOffset.UtcNow.AddMinutes(3).ToUnixTimeSeconds();
            return Jwt(data, "dc+sd-jwt") + "~";
        }
        public string Delegate(JsonObject claims, string parent, string audience)
        {
            var data = claims.DeepClone().AsObject();
            data["sd_hash"] = HashUtf8(parent);
            var closed = Present(data);
            return closed + Jwt(new JsonObject
            {
                ["aud"] = audience, ["nonce"] = "local", ["sd_hash"] = HashUtf8(closed),
                ["iat"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
                ["exp"] = DateTimeOffset.UtcNow.AddMinutes(2).ToUnixTimeSeconds()
            }, "kb+jwt");
        }
        public void Dispose() => key.Dispose();
    }

    public static async Task MandateChecks()
    {
        using var merchant = new MandateSigner();
        using var issuer = new MandateSigner();
        using var holder = new MandateSigner();
        using var receipt = new MandateSigner();
        var shop = new JsonObject { ["id"] = "shop", ["name"] = "Shop", ["website"] = "https://shop.test" };
        var verifier = new Ap2Verifier(shop, [issuer.Jwk()], [issuer.Jwk()], receipt.Jwk(true), [merchant.Jwk()]);
        var items = new JsonArray();
        foreach (string id in new[] { "tea", "juice" })
            items.Add(new JsonObject { ["id"] = id, ["quantity"] = 1, ["unit"] = TeaPrice.ToJson() });
        var request = new JsonObject { ["merchant"] = shop, ["items"] = items };
        var terms = Ap2Verifier.CheckoutPayload(request);
        Require((string?)terms["jti"] != (string?)Ap2Verifier.CheckoutPayload(request)["jti"], "Checkout IDs not unique");
        var total = new Money(500, TeaPrice.Format);
        foreach (var (code, decimals) in new[] { ("JPY", 0), ("USD", 2), ("KWD", 3), ("CLF", 4) })
            Require(Ap2Verifier.ReadCheckoutTotal(new JsonObject { ["currency"] = code, ["total_price"] = 100.0 })
                == Money.Parse("100", new(code, decimals)), "Unexpected AP2 amount scale");
        try
        {
            _ = new Ap2Verifier(shop, [issuer.Jwk()], receiptKey: receipt.Jwk());
            throw new Exception("Public-only signing key passed startup");
        }
        catch (Ap2Exception ex) when (ex.InnerException != null) { }

        var checkout = merchant.Jwt(terms);
        var claim = new JsonObject
        {
            ["vct"] = "mandate.checkout.1", ["checkout_jwt"] = checkout, ["checkout_hash"] = HashUtf8(checkout)
        };
        var expected = new JsonObject
        {
            ["checkoutJwt"] = checkout, ["expected"] = new JsonObject
            {
                ["merchantId"] = "shop", ["total"] = total.ToJson(), ["lineItems"] = items.DeepClone()
            }
        };
        var valid = verifier.VerifyCheckoutMandate(issuer.Present(claim), expected);
        var signedReceipt = (string)valid["receipt"]!;
        _ = verifier.VerifyReceipt(signedReceipt, [receipt.Jwk()], "checkout");
        static void Reject(Action action)
        {
            try { action(); throw new Exception("Untrusted consent was accepted"); }
            catch (Ap2Exception) { }
        }
        Reject(() => verifier.VerifyReceipt(signedReceipt, [merchant.Jwk()], "checkout"));
        Reject(() => verifier.VerifyCheckoutMandate(holder.Present(claim), expected));
        var wrongShop = issuer.Jwt(terms);
        var substituted = claim.DeepClone().AsObject();
        substituted["checkout_jwt"] = wrongShop;
        substituted["checkout_hash"] = HashUtf8(wrongShop);
        var substitutedExpected = expected.DeepClone().AsObject();
        substitutedExpected["checkoutJwt"] = wrongShop;
        Reject(() => verifier.VerifyCheckoutMandate(issuer.Present(substituted), substitutedExpected));
        var missing = claim.DeepClone().AsObject();
        missing["_sd"] = new JsonArray(HashUtf8("undisclosed"));
        Reject(() => verifier.VerifyCheckoutMandate(issuer.Present(missing), expected));

        string Open(string constraints) => issuer.Present(new JsonObject
        {
            ["vct"] = "mandate.checkout.open.1", ["cnf"] = new JsonObject { ["jwk"] = holder.Jwk() },
            ["constraints"] = JsonNode.Parse(constraints)
        });
        var open = Open("""
            [{"type":"checkout.line_items","items":[
              {"quantity":1,"acceptable_items":[{"id":"tea"},{"id":"juice"}]},
              {"quantity":1,"acceptable_items":[{"id":"tea"}]}]}]
            """);
        var delegated = holder.Delegate(claim, open, "shop");
        expected["openMandates"] = new JsonArray(open);
        var verified = verifier.VerifyCheckoutMandate(delegated, expected);
        Require((string?)verified["openCheckoutHashes"]?[0] == HashUtf8(open), "Wrong open mandate reference");
        var partial = Open("""[{"type":"checkout.line_items","items":[{"quantity":1,"acceptable_items":[{"id":"tea"}]}]}]""");
        expected["openMandates"] = new JsonArray(partial);
        Reject(() => verifier.VerifyCheckoutMandate(delegated, expected));
        Reject(() => verifier.VerifyCheckoutMandate(holder.Delegate(claim, partial, "shop"), expected));

        var closed = new JsonObject
        {
            ["vct"] = "mandate.payment.1", ["transaction_id"] = HashUtf8(checkout), ["payee"] = shop.DeepClone(),
            ["payment_amount"] = new JsonObject { ["currency"] = "USD", ["amount"] = 500 }
        };
        var options = new JsonObject
        {
            ["checkoutHash"] = HashUtf8(checkout), ["payee"] = shop.DeepClone(), ["amount"] = total.ToJson(),
            ["openCheckoutHashes"] = verified["openCheckoutHashes"]!.DeepClone()
        };
        var fixedAmount = new JsonObject
        {
            ["vct"] = "mandate.payment.open.1", ["cnf"] = new JsonObject { ["jwk"] = holder.Jwk() },
            ["payment_amount"] = new JsonObject { ["currency"] = "USD", ["amount"] = 499 },
            ["constraints"] = new JsonArray(new JsonObject
            {
                ["type"] = "payment.reference", ["conditional_transaction_id"] = HashUtf8(open)
            })
        };
        var wrong = issuer.Present(fixedAmount);
        options["openMandates"] = new JsonArray(wrong);
        try
        {
            await verifier.VerifyPaymentMandateAsync(holder.Delegate(closed, wrong, "credential-provider"), options);
            throw new Exception("Fixed amount changed");
        }
        catch (Ap2Exception) { }
        fixedAmount["payment_amount"]!["amount"] = 500;
        var payment = issuer.Present(fixedAmount);
        var mandates = new JsonObject
        {
            ["checkoutJwt"] = checkout, ["checkout"] = delegated, ["openCheckout"] = new JsonArray(open),
            ["payment"] = holder.Delegate(closed, payment, "credential-provider"), ["openPayment"] = new JsonArray(payment)
        };
        var buy = Purchase("declined", 500);
        buy["items"] = items.DeepClone();
        buy["mandates"] = mandates;
        using var store = new ProbeStore();
        var method = new SandboxMethod(["fail-before"], allowInProduction: true);
        var engine = new PaymentsEngine(store, [method]) { Ap2 = verifier };
        Require((string?)(await engine.PayAsync(Shopper, buy))["result"] == "failed", "Expected fixture refusal");
        buy["idempotencyKey"] = "accepted";
        Require((string?)(await engine.PayAsync(Shopper, buy))["result"] == "paid", "Refusal consumed the mandate");
        buy["idempotencyKey"] = "reused";
        Require((string?)(await engine.PayAsync(Shopper, buy))["result"] == "declined" && method.Captures == 1,
            "Reused mandate was paid a second time");
        Console.WriteLine("PASS mandate authorities, holder binding, full basket, fixed terms, receipts and reuse.");
    }
}

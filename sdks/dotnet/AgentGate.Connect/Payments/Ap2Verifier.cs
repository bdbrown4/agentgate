using System.Globalization;
using System.Text.RegularExpressions;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

/// <summary>Structured merchant-role AP2 refusal.</summary>
public sealed class Ap2Exception(string code, string reason, Exception? cause = null) : ArgumentException(reason, cause)
{
    /// <summary>Programmatic reason for this refusal.</summary>
    public string Code { get; } = code;
}

/// <summary>Provider policy applied after local checks. Return a nonempty reference on acceptance.</summary>
public interface IMandateVerifier
{
    /// <summary>Provider name included in the verification result.</summary>
    string Name { get; }
    /// <summary>Accept direct or delegated verification.</summary>
    bool Supports(string mode);
    /// <summary>Return a provider confirmation or throw to refuse.</summary>
    ValueTask<string> VerifyPaymentMandateAsync(JsonObject mandate, string checkoutHash, JsonObject payee, Money amount, CancellationToken token);
}

/// <summary>Experimental AgentGate flat mandate profile. Uses host-owned merchant and wallet keys.
/// No network key resolution. Nested delegate_payload and open~~closed wire layouts are unsupported.</summary>
public sealed partial class Ap2Verifier : IPaymentConsentVerifier
{
    /// <summary>Digest algorithm for selective disclosures and mandate references.</summary>
    public const string HashAlgorithm = "sha-256";
    /// <summary>Signed mandate types accepted by this verifier.</summary>
    public static IReadOnlyList<string> Versions => MandateTypes.Values.ToArray();
    /// <summary>Signed mandate type identifiers by role and delegation state.</summary>
    public static IReadOnlyDictionary<string, string> MandateTypes { get; } =
        new System.Collections.ObjectModel.ReadOnlyDictionary<string, string>(new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["checkoutClosed"] = "mandate.checkout.1",
            ["checkoutOpen"] = "mandate.checkout.open.1",
            ["paymentClosed"] = "mandate.payment.1",
            ["paymentOpen"] = "mandate.payment.open.1",
        });
    private readonly JsonObject merchant;
    private readonly JsonObject[] checkoutKeys, paymentKeys, merchantKeys;
    private readonly JsonObject? receiptKey;
    /// <inheritdoc/>
    public string MerchantId => (string)merchant["id"]!;
    /// <summary>Receipt issuer, defaulting to the merchant ID.</summary>
    public string? ReceiptIssuer { get; init; }
    /// <summary>Clock for evaluating mandates and issuing receipts.</summary>
    public TimeProvider Clock { get; init; } = TimeProvider.System;
    /// <summary>Timestamp tolerance, default 60 seconds.</summary>
    public int ClockSkewSeconds { get; init; } = 60;
    /// <summary>Optional credential provider for an additional payment check.</summary>
    public IMandateVerifier? CredentialProvider { get; init; }

    /// <summary>Use issuer JWKs for wallet consent and a separate trustedMerchantKeys
    /// set for checkout_jwt. Without merchant keys, signed checkout verification
    /// fails closed. A validated private key is needed to issue receipts.</summary>
    public Ap2Verifier(JsonObject merchant, IEnumerable<JsonObject> trustedCheckoutKeys,
        IEnumerable<JsonObject>? trustedPaymentKeys = null, JsonObject? receiptKey = null,
        IEnumerable<JsonObject>? trustedMerchantKeys = null)
    {
        this.merchant = Copy(merchant);
        ArgumentException.ThrowIfNullOrEmpty(MerchantId);
        checkoutKeys = trustedCheckoutKeys.Select(Copy).ToArray();
        paymentKeys = trustedPaymentKeys?.Select(Copy).ToArray() ?? checkoutKeys;
        merchantKeys = trustedMerchantKeys?.Select(Copy).ToArray() ?? [];
        this.receiptKey = receiptKey is null ? null : PrepareSigner(receiptKey);
    }
    private static string? Txt(JsonNode? value) => IdentityDocument.Text(value);
    private static JsonObject Copy(JsonObject obj) => obj.DeepClone().AsObject();
    private static Ap2Exception Invalid(string reason = "Invalid mandate evidence", string code = "invalid_credential") => new(code, reason);
    private static void Require(bool ok, string reason = "Invalid mandate evidence", string code = "invalid_credential")
    {
        if (!ok) throw Invalid(reason, code);
    }
    private static void Terms(bool ok) => Require(ok, "Inconsistent checkout terms", "mismatched_terms");
    private static bool Same(JsonNode? a, JsonNode? b) => a is JsonObject x && b is JsonObject y &&
       (x.ContainsKey("id") ? Txt(x["id"]) is { Length: > 0 } id && id == Txt(y["id"]) :
        Txt(x["name"]) is { Length: > 0 } name && name == Txt(y["name"]) &&
        Txt(x["website"]) is { Length: > 0 } website && website == Txt(y["website"]));
    private static MoneyFormat Format(string code) => MoneyFormat.Iso4217(code.ToUpperInvariant());

    private static long Integer(JsonNode? v, bool positive = false)
    {
        Require(JsonNumber.SafeInteger(v, out var n) && n >= 0 && (!positive || n > 0));
        return n;
    }

    /// <summary>Read a signed checkout total exactly, including currencies with zero or three decimals.</summary>
    public static Money ReadCheckoutTotal(JsonObject checkout)
    {
        if (checkout["totals"] is JsonObject t && Txt(t["currency"]) is string c)
        {
            Terms(!checkout.ContainsKey("currency") || Txt(checkout["currency"]) == c);
            return new Money(Integer(t["total"], true), Format(c));
        }
        var format = Format(Txt(checkout["currency"]) ?? throw Invalid());
        // Shift the decimal point before reading as a safe integer. This
        // accepts 100.0 JPY and rejects every fractional minor currency unit.
        Require(JsonNumber.Read(checkout["total_price"], out var value) && value.Sign > 0);
        long position = value.Position + format.Decimals;
        Terms(position >= value.Digits.Length && position <= 16);
        return new Money(long.Parse(value.Digits.PadRight((int)position, '0'), CultureInfo.InvariantCulture), format);
    }

    private static string[] Basket(JsonNode? raw)
    {
        var a = raw?.AsArray() ?? throw Invalid();
        Terms(a.Count is > 0 and <= 500);
        return a.Select(i =>
        {
            Terms(Txt(i?["id"]) is { Length: > 0 });
            return Arguments.HashArguments(new JsonArray(Txt(i!["id"]), Integer(i["quantity"], true)));
        }).Order(StringComparer.Ordinal).ToArray();
    }

    /// <summary>Produce merchant checkout claims for the host's signer.</summary>
    public static JsonObject CheckoutPayload(JsonObject input)
    {
        var items = input["items"]!.AsArray();
        _ = Basket(items);
        string code = Txt(input["currency"]) ?? Txt(items[0]!["unit"]!["format"]!["code"]) ?? throw Invalid();
        var fmt = Format(code);
        long total = 0;
        JsonArray lines = [];
        foreach (var item in items.OfType<JsonObject>())
        {
            var unit = Money.Read(item["unit"], true);
            Terms(unit.Format == fmt && fmt.Code == code);
            var n = Integer(item["quantity"], true);
            total = checked(total + n * unit.Minor);
            var id = Txt(item["id"]);
            lines.Add(new JsonObject { ["id"] = id, ["quantity"] = n, ["product"] = new JsonObject { ["id"] = id, ["title"] = Txt(item["title"]) ?? id } });
        }
        Terms(total is > 0 and <= Money.MaxMinor);
        long now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var payload = new JsonObject
        {
            ["jti"] = Guid.NewGuid().ToString(),
            ["merchant"] = input["merchant"]!.DeepClone(),
            ["currency"] = code,
            ["iat"] = now,
            ["exp"] = now + 600,
            ["line_items"] = lines,
            ["totals"] = new JsonObject { ["currency"] = code, ["total"] = total }
        };
        if (Txt(input["orderId"]) is string order) payload["order_id"] = order;
        return payload;
    }

    // The common profile accepts a date at UTC midnight or an instant with
    // seconds, an explicit zone and optionally 1-3 fractional digits.
    private static readonly Regex Instant = new(
        @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9]))?\z",
        RegexOptions.NonBacktracking | RegexOptions.CultureInvariant);
    private static DateTimeOffset When(JsonNode? value)
    {
        var raw = Txt(value) ?? throw Invalid();
        Require(raw.Length <= 29 && Instant.IsMatch(raw));
        bool offset = raw.Length > 10 && !raw.EndsWith('Z');
        int end = raw.Length - (offset ? 6 : raw.Length > 10 ? 1 : 0);
        var date = DateTimeOffset.ParseExact(raw[..end],
            ["yyyy-MM-dd", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm:ss.FFF"],
            CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal);
        if (!offset) return date;
        int minutes = int.Parse(raw.AsSpan(end + 1, 2), CultureInfo.InvariantCulture) * 60 +
            int.Parse(raw.AsSpan(end + 4, 2), CultureInfo.InvariantCulture);
        return date.AddMinutes(raw[end] == '+' ? -minutes : minutes);
    }

    private void Constraints(string kind, JsonArray limits, JsonObject claims, JsonArray? openCheckoutHashes = null)
    {
        static void Check(bool ok) => Require(ok, "Unresolved mandate constraint", "unresolved_constraint");
        foreach (var raw in limits)
        {
            var c = raw?.AsObject() ?? throw Invalid();
            switch (Txt(c["type"]))
            {
                case "payment.amount_range":
                    var amount = kind == "checkout" ? ReadCheckoutTotal(claims) :
                       new Money(Integer(claims["payment_amount"]!["amount"], true), Format(Txt(claims["payment_amount"]!["currency"])!));
                    Check(Txt(c["currency"]) == amount.Format.Code && (c.ContainsKey("min") || c.ContainsKey("max")));
                    if (c.ContainsKey("min")) Check(amount.Minor >= Integer(c["min"]));
                    if (c.ContainsKey("max")) Check(amount.Minor <= Integer(c["max"]));
                    break;
                case "payment.allowed_payees":
                case "checkout.allowed_merchants":
                    var target = claims[Txt(c["type"]) == "payment.allowed_payees" ? "payee" : "merchant"];
                    Check(c["allowed"] is JsonArray list && list.Any(k => Same(k, target)));
                    break;
                case "payment.reference":
                    Check(kind == "payment" && Txt(c["conditional_transaction_id"]) is { Length: > 0 } digest &&
                        openCheckoutHashes?.Any(hash => Txt(hash) == digest) == true);
                    break;
                case "payment.execution_date":
                    var now = Clock.GetUtcNow();
                    var requested = claims.ContainsKey("execution_date") ? When(claims["execution_date"]) : now;
                    Check(c.ContainsKey("not_before") || c.ContainsKey("not_after"));
                    if (c.ContainsKey("not_before"))
                    {
                        var start = When(c["not_before"]);
                        Check(now >= start && requested >= start);
                    }
                    if (c.ContainsKey("not_after"))
                    {
                        var end = When(c["not_after"]);
                        Check(now <= end && requested <= end);
                    }
                    break;
                case "checkout.line_items":
                    Check(kind == "checkout" && CoversBasket(claims["line_items"]?.AsArray(), c["items"]?.AsArray()));
                    break;
                default: Check(false); break;
            }
        }
    }

    /// <summary>Verify the exact signed checkout, expected revision, line items, merchant and amount.</summary>
    public JsonObject VerifyCheckoutMandate(string presentation, JsonObject options)
    {
        try
        {
            var ev = VerifyEvidence("checkout", presentation, options);
            var jwt = Txt(options["checkoutJwt"]) ?? throw Invalid();
            var hash = Digest(jwt);
            Terms(Txt(ev.Claims["checkout_jwt"]) == jwt && Txt(ev.Claims["checkout_hash"]) == hash);
            var signed = VerifySignature(jwt, merchantKeys);
            var view = options["expected"]!.AsObject();
            Terms(Same(signed["merchant"], merchant) && Txt(view["merchantId"]) == MerchantId && ReadCheckoutTotal(signed) == Money.Read(view["total"]));
            if (view.ContainsKey("revision"))
            {
                var revision = Txt(signed["revision"]) ?? Integer(signed["revision"]).ToString(CultureInfo.InvariantCulture);
                Terms(revision == Txt(view["revision"]));
            }
            if (view.ContainsKey("lineItems")) Terms(Basket(signed["line_items"]).SequenceEqual(Basket(view["lineItems"])));
            Constraints("checkout", ev.Limits, signed);
            var receipt = new JsonObject { ["status"] = "Success", ["reference"] = ev.Hash };
            if (Txt(signed["order_id"]) is string id) receipt["order_id"] = id;
            return new JsonObject
            {
                ["openCheckoutHashes"] = ev.OpenHashes,
                ["openClaimHashes"] = ev.OpenClaimHashes,
                ["checkoutJwt"] = jwt,
                ["checkoutHash"] = hash,
                ["checkout"] = signed,
                ["mode"] = ev.Mode,
                ["receipt"] = IssueReceipt("checkout", receipt)
            };
        }
        catch (Exception ex) when (ex is not (Ap2Exception or OperationCanceledException)) { throw Invalid(); }
    }

    /// <summary>Check the payment against the verified checkout and optionally consult a provider.</summary>
    public async ValueTask<JsonObject> VerifyPaymentMandateAsync(string presentation, JsonObject options, CancellationToken token = default)
    {
        try
        {
            var hash = Txt(options["checkoutHash"]) ?? throw Invalid();
            var payee = options["payee"]!.AsObject();
            var amount = Money.Read(options["amount"]);
            Terms(hash.Length > 0 && Same(payee, merchant) && Format(amount.Format.Code) == amount.Format);
            var ev = VerifyEvidence("payment", presentation, options);
            var p = ev.Claims["payment_amount"]!.AsObject();
            Terms(Txt(ev.Claims["transaction_id"]) == hash && Same(ev.Claims["payee"], payee) &&
                Integer(p["amount"], true) == amount.Minor && Txt(p["currency"]) == amount.Format.Code);
            if (ev.Claims.ContainsKey("execution_date")) Terms(When(ev.Claims["execution_date"]) <= Clock.GetUtcNow());
            Constraints("payment", ev.Limits, ev.Claims, options["openCheckoutHashes"]?.AsArray());
            string authority = "local-crypto", reference = ev.Hash;
            if (CredentialProvider is not null)
            {
                Require(CredentialProvider.Supports(ev.Mode), "Unsupported mandate mode", "unsupported_mode");
                reference = await CredentialProvider.VerifyPaymentMandateAsync(Copy(ev.Claims), hash, Copy(payee), amount, token);
                Require(!string.IsNullOrEmpty(reference), "Payment mandate refused", "invalid_mandate");
                authority = CredentialProvider.Name;
            }
            var receipt = IssueReceipt("payment", new JsonObject { ["status"] = "Success", ["reference"] = ev.Hash, ["payment_id"] = reference });
            return new JsonObject
            {
                ["openClaimHashes"] = ev.OpenClaimHashes,
                ["checkoutHash"] = hash,
                ["payee"] = Copy(payee),
                ["amount"] = amount.ToJson(),
                ["verifiedBy"] = authority,
                ["mode"] = ev.Mode,
                ["reference"] = reference,
                ["receipt"] = receipt
            };
        }
        catch (Exception ex) when (ex is not (Ap2Exception or OperationCanceledException)) { throw Invalid(); }
    }
    /// <inheritdoc/>
    public async ValueTask<JsonObject> VerifyPairAsync(JsonObject mandates, Money total, JsonArray items, CancellationToken token)
    {
        var checkout = VerifyCheckoutMandate(Txt(mandates["checkout"]) ?? throw Invalid(), new JsonObject
        {
            ["checkoutJwt"] = Txt(mandates["checkoutJwt"]),
            ["openMandates"] = mandates["openCheckout"]?.DeepClone(),
            ["expected"] = new JsonObject { ["merchantId"] = MerchantId, ["total"] = total.ToJson(), ["lineItems"] = items.DeepClone() }
        });
        var hash = Txt(checkout["checkoutHash"]);
        var payment = await VerifyPaymentMandateAsync(Txt(mandates["payment"]) ?? throw Invalid(), new JsonObject
        {
            ["checkoutHash"] = hash,
            ["openCheckoutHashes"] = checkout["openCheckoutHashes"]!.DeepClone(),
            ["openMandates"] = mandates["openPayment"]?.DeepClone(),
            ["payee"] = Copy(merchant),
            ["amount"] = total.ToJson()
        }, token);
        var claims = new JsonArray();
        foreach (var proof in new[] { checkout, payment })
            foreach (var digest in proof["openClaimHashes"]!.AsArray()) claims.Add(Txt(digest));
        return new JsonObject { ["openClaimHashes"] = claims, ["checkoutReceipt"] = Txt(checkout["receipt"]), ["paymentReceipt"] = Txt(payment["receipt"]), ["checkoutHash"] = hash };
    }

    private static void ReceiptFields(string kind, JsonObject doc, string? mandateHash = null)
    {
        Require(kind is "payment" or "checkout" && Txt(doc["status"]) is "Success" or "Error" &&
            Txt(doc["reference"]) is { Length: > 0 } reference && (mandateHash is null || reference == mandateHash) &&
            (kind == "payment" ? Txt(doc["payment_id"]) is { Length: > 0 } : !doc.ContainsKey("payment_id")),
            "Invalid receipt fields", "invalid_receipt");
    }
    /// <summary>Issue a signed checkout or payment receipt for the mandate digest.</summary>
    public string IssueReceipt(string kind, JsonObject claims)
    {
        ReceiptFields(kind, claims);
        var payload = new JsonObject { ["iat"] = Clock.GetUtcNow().ToUnixTimeSeconds(), ["iss"] = ReceiptIssuer ?? MerchantId };
        foreach (string k in new[] { "status", "reference", "error", "error_description", "order_id", "payment_id", "psp_confirmation_id" })
            if (claims[k] is JsonNode value) payload[k] = value.DeepClone();
        try { return Sign(payload, receiptKey ?? throw Invalid()); }
        catch (Exception ex) when (ex is not OperationCanceledException) { throw new Ap2Exception("invalid_receipt", "Receipt signing unavailable", ex); }
    }

    /// <summary>Verify the configured issuer, signed timestamp, status, purpose and optional mandate reference.</summary>
    public JsonObject VerifyReceipt(string token, IEnumerable<JsonObject> keys, string kind, string? mandateHash = null)
    {
        try
        {
            var payload = VerifySignature(token, keys, false);
            Require(Txt(payload["iss"]) == (ReceiptIssuer ?? MerchantId) && payload.ContainsKey("iat"));
            ReceiptFields(kind, payload, mandateHash);
            return payload;
        }
        catch (Exception ex) when (ex is not OperationCanceledException) { throw Invalid("Invalid receipt", "invalid_receipt"); }
    }
}

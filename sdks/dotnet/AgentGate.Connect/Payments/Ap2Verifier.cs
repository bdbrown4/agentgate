using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

/// <summary>Structured merchant-role AP2 refusal.</summary>
public sealed class Ap2Exception(string code,string reason):ArgumentException(reason)
{
    /// <summary>Programmatic reason for this refusal.</summary>
    public string Code{get;}=code;
}

/// <summary>Provider policy applied after local checks. Return a nonempty reference on acceptance.</summary>
public interface IMandateVerifier
{
    /// <summary>Provider name included in the verification result.</summary>
    string Name{get;}
    /// <summary>Accept direct or delegated verification.</summary>
    bool Supports(string mode);
    /// <summary>Return a provider confirmation or throw to refuse.</summary>
    ValueTask<string> VerifyPaymentMandateAsync(JsonObject mandate,string checkoutHash,JsonObject payee,Money amount,CancellationToken token);
}

/// <summary>AP2 v0.2 merchant role. Trust comes from host-owned issuer keys. No network key resolution.</summary>
public sealed partial class Ap2Verifier:IPaymentConsentVerifier
{
    /// <summary>Digest algorithm for selective disclosures and mandate references.</summary>
    public const string HashAlgorithm="sha-256";
    /// <summary>Signed mandate types accepted by this verifier.</summary>
    public static IReadOnlyList<string> Versions => MandateTypes.Values.ToArray();
    /// <summary>Signed mandate type identifiers by role and delegation state.</summary>
    public static IReadOnlyDictionary<string, string> MandateTypes { get; } =
        new System.Collections.ObjectModel.ReadOnlyDictionary<string, string>(new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["checkoutClosed"] = "mandate.checkout.1", ["checkoutOpen"] = "mandate.checkout.open.1",
            ["paymentClosed"] = "mandate.payment.1", ["paymentOpen"] = "mandate.payment.open.1",
        });
    private readonly JsonObject merchant;
    private readonly JsonObject[] checkoutKeys,paymentKeys;
    private readonly JsonObject? receiptKey;
    /// <inheritdoc/>
    public string MerchantId=>(string)merchant["id"]!;
    /// <summary>Receipt issuer, defaulting to the merchant ID.</summary>
    public string? ReceiptIssuer{get;init;}
    /// <summary>Clock for evaluating mandates and issuing receipts.</summary>
    public TimeProvider Clock{get;init;}=TimeProvider.System;
    /// <summary>Timestamp tolerance, default 60 seconds.</summary>
    public int ClockSkewSeconds{get;init;}=60;
    /// <summary>Optional credential provider for an additional payment check.</summary>
    public IMandateVerifier? CredentialProvider{get;init;}

    /// <summary>Use public JWK sets for verification. A private key is needed to issue receipts.</summary>
    public Ap2Verifier(JsonObject merchant,IEnumerable<JsonObject> trustedCheckoutKeys,
        IEnumerable<JsonObject>? trustedPaymentKeys=null,JsonObject? receiptKey=null)
    {
        this.merchant=Copy(merchant);
        ArgumentException.ThrowIfNullOrEmpty(MerchantId);
        checkoutKeys=trustedCheckoutKeys.Select(Copy).ToArray();
        paymentKeys=trustedPaymentKeys?.Select(Copy).ToArray()??checkoutKeys;
        this.receiptKey=receiptKey is not null?Copy(receiptKey):null;
    }
    private static string? Txt(JsonNode? value)=>IdentityDocument.Text(value);
    private static JsonObject Copy(JsonObject obj)=>obj.DeepClone().AsObject();
    private static Ap2Exception Invalid(string reason="Invalid mandate evidence",string code="invalid_credential")=>new(code,reason);
    private static void Require(bool ok,string reason="Invalid mandate evidence",string code="invalid_credential")
    {
        if(!ok)throw Invalid(reason,code);
    }
    private static void Terms(bool ok)=>Require(ok,"Inconsistent checkout terms","mismatched_terms");
    private static bool Same(JsonNode? a,JsonNode? b)=>a is JsonObject x&&b is JsonObject y&&
       (x.ContainsKey("id")?Txt(x["id"]) is {Length:>0} id&&id==Txt(y["id"]):
        Txt(x["name"]) is {Length:>0} name&&name==Txt(y["name"]));
    private static MoneyFormat Format(string code)
    {
        string c=code.ToUpperInvariant();
        return new(c,c switch{"JPY" or "KRW" or "VND" or "CLP" or "ISK"=>0,"BHD" or "KWD" or "JOD" or "OMR" or "TND"=>3,_=>2});
    }
    private static long Integer(JsonNode? v,bool positive=false)
    {
        Require(v?.GetValueKind()==JsonValueKind.Number);
        long n=v!.Deserialize<long>();
        Require(n is >=0 and <=Money.MaxMinor&&(!positive||n>0));
        return n;
    }
    /// <summary>Read a signed checkout total exactly, including currencies with zero or three decimals.</summary>
    public static Money ReadCheckoutTotal(JsonObject checkout)
    {
        if(checkout["totals"] is JsonObject t&&Txt(t["currency"]) is string c)
        {
            Terms(!checkout.ContainsKey("currency")||Txt(checkout["currency"])==c);
            return new Money(Integer(t["total"],true),Format(c));
        }
        Terms(checkout["total_price"]?.GetValueKind()==JsonValueKind.Number);
        var x=Money.Parse(checkout["total_price"]!.ToJsonString(),Format(Txt(checkout["currency"])??throw Invalid()));
        Terms(x.Minor>0);
        return x;
    }

    private static string[] Basket(JsonNode? raw)
    {
        var a=raw?.AsArray()??throw Invalid();
        Terms(a.Count>0);
        return a.Select(i=>
        {
            Terms(Txt(i?["id"]) is {Length:>0});
            return Arguments.HashArguments(new JsonArray(Txt(i!["id"]),Integer(i["quantity"],true)));
        }).Order(StringComparer.Ordinal).ToArray();
    }

    /// <summary>Produce merchant checkout claims for the host's signer.</summary>
    public static JsonObject CheckoutPayload(JsonObject input)
    {
        var items=input["items"]!.AsArray();
        _=Basket(items);
        string code=Txt(input["currency"])??Txt(items[0]!["unit"]!["format"]!["code"])??throw Invalid();
        var fmt=Format(code);
        long total=0;
        JsonArray lines=[];
        foreach(var item in items.OfType<JsonObject>())
        {
            var unit=Money.Read(item["unit"],true);
            Terms(unit.Format==fmt&&fmt.Code==code);
            var n=Integer(item["quantity"],true);
            total=checked(total+n*unit.Minor);
            var id=Txt(item["id"]);
            lines.Add(new JsonObject{["id"]=id,["quantity"]=n,["product"]=new JsonObject{["id"]=id,["title"]=Txt(item["title"])??id}});
        }
        Terms(total is >0 and <=Money.MaxMinor);
        long now=DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var payload=new JsonObject{["merchant"]=input["merchant"]!.DeepClone(),["currency"]=code,["iat"]=now,["exp"]=now+600,
           ["line_items"]=lines,["totals"]=new JsonObject{["currency"]=code,["total"]=total}};
        if(Txt(input["orderId"]) is string order)payload["order_id"]=order;
        return payload;
    }

    private static DateTimeOffset When(JsonNode? n)=>DateTimeOffset.ParseExact(Txt(n)??throw Invalid(),
       ["yyyy-MM-dd","yyyy-MM-dd'T'HH:mm:ssK","yyyy-MM-dd'T'HH:mm:ss.FFFK"],
       CultureInfo.InvariantCulture,DateTimeStyles.AssumeUniversal|DateTimeStyles.AdjustToUniversal);
    private void Constraints(string kind,JsonArray limits,JsonObject claims,string hash)
    {
        static void Check(bool ok)=>Require(ok,"Unresolved mandate constraint","unresolved_constraint");
        foreach(var raw in limits)
        {
            var c=raw?.AsObject()??throw Invalid();
            switch(Txt(c["type"]))
            {
                case "payment.amount_range":
                    var amount=kind=="checkout"?ReadCheckoutTotal(claims):
                       new Money(Integer(claims["payment_amount"]!["amount"],true),Format(Txt(claims["payment_amount"]!["currency"])!));
                    Check(Txt(c["currency"])==amount.Format.Code&&(c.ContainsKey("min")||c.ContainsKey("max")));
                    if(c.ContainsKey("min"))Check(amount.Minor>=Integer(c["min"]));
                    if(c.ContainsKey("max"))Check(amount.Minor<=Integer(c["max"]));
                    break;
                case "payment.allowed_payees":case "checkout.allowed_merchants":
                    var target=claims[Txt(c["type"])=="payment.allowed_payees"?"payee":"merchant"];
                    Check(c["allowed"] is JsonArray list&&list.Any(k=>Same(k,target)));
                    break;
                case "payment.reference":Check(Txt(c["conditional_transaction_id"])==hash);break;
                case "payment.execution_date":
                    var t=claims.ContainsKey("execution_date")?When(claims["execution_date"]):Clock.GetUtcNow();
                    Check(c.ContainsKey("not_before")||c.ContainsKey("not_after"));
                    if(c.ContainsKey("not_before"))Check(t>=When(c["not_before"]));
                    if(c.ContainsKey("not_after"))Check(t<=When(c["not_after"]));
                    break;
                case "checkout.line_items":
                    var pool=new Dictionary<string,long>();
                    foreach(var row in claims["line_items"]!.AsArray())
                    {
                        string id=Txt(row!["id"])??throw Invalid();
                        pool[id]=checked(pool.GetValueOrDefault(id)+(row.AsObject().ContainsKey("quantity")?Integer(row["quantity"],true):1));
                    }
                    Check(c["items"] is JsonArray{Count:>0});
                    foreach(var row in c["items"]!.AsArray())
                    {
                        var need=row!.AsObject().ContainsKey("quantity")?Integer(row["quantity"],true):1;
                        foreach(var item in row["acceptable_items"]!.AsArray())
                        {
                            var id=Txt(item!["id"])??throw Invalid();
                            var available=pool.GetValueOrDefault(id);
                            var take=Math.Min(available,need);
                            pool[id]=available-take;need-=take;
                            if(need==0)break;
                        }
                        Check(need==0);
                    }
                    break;
                default:Check(false);break;
            }
        }
    }

    /// <summary>Verify the exact signed checkout, expected revision, line items, merchant and amount.</summary>
    public JsonObject VerifyCheckoutMandate(string presentation,JsonObject options)
    {
        try
        {
            var ev=VerifyEvidence("checkout",presentation,options);
            var jwt=Txt(options["checkoutJwt"])??throw Invalid();
            var hash=Digest(jwt);
            Terms(Txt(ev.Claims["checkout_jwt"])==jwt&&Txt(ev.Claims["checkout_hash"])==hash);
            var signed=VerifySignature(jwt,checkoutKeys);
            var view=options["expected"]!.AsObject();
            Terms(Same(signed["merchant"],merchant)&&Txt(view["merchantId"])==MerchantId&&ReadCheckoutTotal(signed)==Money.Read(view["total"]));
            if(view.ContainsKey("revision"))Terms(signed["revision"] is not null&&signed["revision"]!.ToString()==Txt(view["revision"]));
            if(view.ContainsKey("lineItems"))Terms(Basket(signed["line_items"]).SequenceEqual(Basket(view["lineItems"])));
            Constraints("checkout",ev.Limits,signed,hash);
            var receipt=new JsonObject{["status"]="Success",["reference"]=ev.Hash};
            if(Txt(signed["order_id"]) is string id)receipt["order_id"]=id;
            return new JsonObject{["checkoutJwt"]=jwt,["checkoutHash"]=hash,["checkout"]=signed,["mode"]=ev.Mode,["receipt"]=IssueReceipt("checkout",receipt)};
        }
        catch(Exception ex)when(ex is not (Ap2Exception or OperationCanceledException)){throw Invalid();}
    }

    /// <summary>Check the payment against the verified checkout and optionally consult a provider.</summary>
    public async ValueTask<JsonObject> VerifyPaymentMandateAsync(string presentation,JsonObject options,CancellationToken token=default)
    {
        try
        {
            var hash=Txt(options["checkoutHash"])??throw Invalid();
            var payee=options["payee"]!.AsObject();
            var amount=Money.Read(options["amount"]);
            Terms(hash.Length>0&&Same(payee,merchant)&&Format(amount.Format.Code)==amount.Format);
            var ev=VerifyEvidence("payment",presentation,options);
            var p=ev.Claims["payment_amount"]!.AsObject();
            Terms(Txt(ev.Claims["transaction_id"])==hash&&Same(ev.Claims["payee"],payee)&&
                Integer(p["amount"],true)==amount.Minor&&Txt(p["currency"])==amount.Format.Code);
            Constraints("payment",ev.Limits,ev.Claims,hash);
            string authority="local-crypto",reference=ev.Hash;
            if(CredentialProvider is not null)
            {
                Require(CredentialProvider.Supports(ev.Mode),"Unsupported mandate mode","unsupported_mode");
                reference=await CredentialProvider.VerifyPaymentMandateAsync(Copy(ev.Claims),hash,Copy(payee),amount,token);
                Require(!string.IsNullOrEmpty(reference),"Payment mandate refused","invalid_mandate");
                authority=CredentialProvider.Name;
            }
            var receipt=IssueReceipt("payment",new JsonObject{["status"]="Success",["reference"]=ev.Hash,["payment_id"]=reference});
            return new JsonObject{["checkoutHash"]=hash,["payee"]=Copy(payee),["amount"]=amount.ToJson(),["verifiedBy"]=authority,
                ["mode"]=ev.Mode,["reference"]=reference,["receipt"]=receipt};
        }
        catch(Exception ex)when(ex is not (Ap2Exception or OperationCanceledException)){throw Invalid();}
    }
    /// <inheritdoc/>
    public async ValueTask<JsonObject> VerifyPairAsync(JsonObject mandates,Money total,JsonArray items,CancellationToken token)
    {
        var checkout=VerifyCheckoutMandate(Txt(mandates["checkout"])??throw Invalid(),new JsonObject{
            ["checkoutJwt"]=Txt(mandates["checkoutJwt"]),["openMandates"]=mandates["openCheckout"]?.DeepClone(),
            ["expected"]=new JsonObject{["merchantId"]=MerchantId,["total"]=total.ToJson(),["lineItems"]=items.DeepClone()}});
        var hash=Txt(checkout["checkoutHash"]);
        var payment=await VerifyPaymentMandateAsync(Txt(mandates["payment"])??throw Invalid(),new JsonObject{
            ["checkoutHash"]=hash,["openMandates"]=mandates["openPayment"]?.DeepClone(),["payee"]=Copy(merchant),["amount"]=total.ToJson()},token);
        return new JsonObject{["checkoutReceipt"]=Txt(checkout["receipt"]),["paymentReceipt"]=Txt(payment["receipt"]),["checkoutHash"]=hash};
    }

    private static void ReceiptFields(string kind,JsonObject doc,string? mandateHash=null)
    {
        Require(kind is "payment" or "checkout"&&Txt(doc["status"]) is "Success" or "Error"&&
            Txt(doc["reference"]) is {Length:>0} reference&&(mandateHash is null||reference==mandateHash)&&
            (kind=="payment"?Txt(doc["payment_id"]) is {Length:>0}:!doc.ContainsKey("payment_id")),
            "Invalid receipt fields","invalid_receipt");
    }
    /// <summary>Issue a signed checkout or payment receipt for the mandate digest.</summary>
    public string IssueReceipt(string kind,JsonObject claims)
    {
        ReceiptFields(kind,claims);
        var payload=new JsonObject{["iat"]=Clock.GetUtcNow().ToUnixTimeSeconds(),["iss"]=ReceiptIssuer??MerchantId};
        foreach(string k in new[]{"status","reference","error","error_description","order_id","payment_id","psp_confirmation_id"})
            if(claims[k] is JsonNode value)payload[k]=value.DeepClone();
        try{return Sign(payload,receiptKey??throw Invalid());}
        catch(Exception ex)when(ex is not OperationCanceledException){throw Invalid("Receipt signing unavailable","invalid_receipt");}
    }

    /// <summary>Verify the configured issuer, signed timestamp, status, purpose and optional mandate reference.</summary>
    public JsonObject VerifyReceipt(string token,IEnumerable<JsonObject> keys,string kind,string? mandateHash=null)
    {
        try
        {
            var payload=VerifySignature(token,keys,false);
            Require(Txt(payload["iss"])==(ReceiptIssuer??MerchantId)&&payload.ContainsKey("iat"));
            ReceiptFields(kind,payload,mandateHash);
            return payload;
        }
        catch(Exception ex)when(ex is not OperationCanceledException){throw Invalid("Invalid receipt","invalid_receipt");}
    }
}

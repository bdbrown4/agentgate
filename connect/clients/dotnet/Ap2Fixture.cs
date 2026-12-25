using AgentGate.Connect;
using System.Text.Json.Nodes;
using AgentGate.Connect.Payments;
sealed partial class Consumer
{

    private sealed class FixtureProvider(JsonObject config):IMandateVerifier
    {
        public string Name=>"fixture";
        public bool Supports(string mode)=>config["providerModes"]?.AsArray().Any(m=>(string?)m==mode)??true;
        public ValueTask<string> VerifyPaymentMandateAsync(JsonObject mandate,string checkoutHash,JsonObject payee,Money amount,CancellationToken token)=>
            ValueTask.FromResult((string?)config["provider"]=="yes"&&checkoutHash==(string?)mandate["transaction_id"]&&
                (string?)payee["id"]==(string?)config["merchant"]!["id"]?"approved":"");
    }
    private async Task<object> TestAp2(JsonObject c)
    {
        try
        {
            var a=new Ap2Verifier(c["merchant"]!.AsObject(),c["checkoutKeys"]!.AsArray().OfType<JsonObject>(),c["paymentKeys"]!.AsArray().OfType<JsonObject>(),
                c["receiptKey"]?.AsObject(),c["merchantKeys"]?.AsArray().OfType<JsonObject>())
            {
                Clock=new AcpClock((long)c["clock"]!),ClockSkewSeconds=0,
                CredentialProvider=c.ContainsKey("provider")?new FixtureProvider(c):null
            };
            var opts=c["options"]?.AsObject()??new JsonObject();
            var value=c["value"]!;
            switch((string)c["action"]!)
            {
                case "read":return Ap2Verifier.ReadCheckoutTotal(value.AsObject()).ToJson();
                case "payload":return Ap2Verifier.CheckoutPayload(value.AsObject());
                case "checkout":return a.VerifyCheckoutMandate((string)value!,opts);
                case "payment":return await a.VerifyPaymentMandateAsync((string)value!,opts);
                case "issue":return a.IssueReceipt((string)c["kind"]!,value.AsObject());
                case "receipt":return a.VerifyReceipt((string)value!,opts["keys"]!.AsArray().OfType<JsonObject>(),(string)opts["kind"]!,(string?)opts["mandateHash"]);
                case "engine":
                    var sim=new SandboxMethod();
                    var engine=new PaymentsEngine(store,[sim]){Ap2=a};
                    var result=await engine.PayAsync(PaymentUser("owner"),value.AsObject());
                    return new{result=(string?)result["result"],captures=sim.Captures};
                default:throw new InvalidOperationException("Unknown fixture");
            }
        }
        catch(Exception e)when(e is ArgumentException or FormatException or OverflowException or System.Text.Json.JsonException){return new{refused=true};}
    }
}

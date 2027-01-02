using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

public sealed partial class AcpSurface
{
    private const string CompletionTool = "acp__checkout_complete";

    private async Task<Reply> Complete(AgentGateway gateway, Principal who, JsonObject rec, JsonObject body,
        Mutation mutation, CancellationToken token)
    {
        var session = rec["session"]!.AsObject();
        string previous = Text(session["status"])!;
        bool recovering = previous == "complete_in_progress";
        if (previous == "completed") return Ok(rec);
        if (previous == "canceled") return Error(409, "session_canceled", "The checkout was canceled");
        if (body["payment_data"] is not JsonObject data || Text(data["handler_id"]) is not { Length: > 0 } handlerId)
            return Error(400, "missing_payment_data", "payment_data with a handler and credential is required", "$.payment_data");

        // Snapshot 2026-04-17 puts the credential under instrument. Keep
        // accepting the legacy field only when its meaning is unambiguous.
        var credential = data["instrument"] is JsonObject instrument && instrument["credential"] is JsonObject wire
            ? Text(wire["token"]) : null;
        if (!data.ContainsKey("instrument")) credential = Text(data["token"]);
        if (string.IsNullOrWhiteSpace(credential) || data.ContainsKey("token") && Text(data["token"]) != credential)
            return Error(400, "missing_payment_data", "Provide one unambiguous instrument credential", "$.payment_data");

        var handler = merchant.Handlers().OfType<JsonObject>().FirstOrDefault(h => Text(h["id"]) == handlerId);
        if (handler == null) return Error(400, "unsupported_handler", "Unknown payment handler");
        var method = Method == null ? handlerId : Method(Copy(handler));
        try
        {
            if (string.IsNullOrWhiteSpace(method)) throw new ArgumentException();
            _ = engine.Method(method);
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException)
        {
            return Error(400, "unsupported_handler", "No payment method is configured for this handler");
        }
        if (body.ContainsKey("buyer"))
        {
            if (body["buyer"] is not JsonObject buyer || recovering && !JsonNode.DeepEquals(buyer, session["buyer"]))
                return Error(400, "invalid_buyer", "Buyer information is invalid for this checkout");
            session["buyer"] = buyer.DeepClone();
        }

        JsonObject? mandates = null;
        if (body["mandates"] is JsonObject raw && Text(raw["checkout"]) is string checkout && Text(raw["payment"]) is string payment)
        {
            if (Text(rec["checkoutJwt"]) is not string jwt)
                return Error(500, "checkout_not_signed", "The merchant has no signed checkout");
            if (raw.ContainsKey("checkout_jwt") && Text(raw["checkout_jwt"]) != jwt)
                return Error(400, "checkout_mismatch", "The mandates are bound to a different checkout");
            mandates = new JsonObject { ["checkout"] = checkout, ["payment"] = payment, ["checkoutJwt"] = jwt };
            if (raw["open_checkout"] is JsonArray oc) mandates["openCheckout"] = oc.DeepClone();
            if (raw["open_payment"] is JsonArray op) mandates["openPayment"] = op.DeepClone();
        }
        else if (engine.Ap2 != null || RequireAp2)
            return Error(400, "ap2_mandate_required", "This merchant requires AP2 Checkout and Payment Mandates", "$.mandates");
        var total = new Money(Total(session), Format);
        AcpTokenInput TokenInput() => new(handlerId, credential, who.Id, total, Copy(session));
        if (rec["redemption"] == null)
        {
            try { await merchant.ValidateTokenAsync(TokenInput(), token); }
            catch (Exception) when (!token.IsCancellationRequested)
            {
                return Error(400, "invalid_payment_token", "The payment token is invalid for this checkout");
            }
        }

        int attempt = (int?)rec["paymentAttempt"] ?? 0;
        string key = $"acp:{session["id"]}:r{rec["revision"]}" + (attempt == 0 ? "" : $":a{attempt}");
        if (recovering && HasExpired(session))
        {
            // A restart can leave the session locked even if dispatch never began.
            var prior = await engine.AttemptAsync(who, key, CompletionTool, token);
            if (!prior.Dispatched)
            {
                session["status"] = "expired";
                await mutation.SaveAsync(rec, Retention(rec), token);
                return Error(409, "session_expired", "The checkout expired before payment");
            }
        }

        var items = new JsonArray();
        foreach (var line in session["line_items"]!.AsArray().OfType<JsonObject>())
            items.Add(new JsonObject
            {
                ["id"] = Text(line["id"]),
                ["quantity"] = (int)line["quantity"]!,
                ["unit"] = new Money((long)line["unit_amount"]!, Format).ToJson()
            });
        var input = new JsonObject
        {
            ["action"] = "checkout:complete",
            ["merchant"] = merchant.Name,
            ["items"] = items,
            ["total"] = total.ToJson(),
            ["idempotencyKey"] = key,
            ["tool"] = CompletionTool,
            ["method"] = method,
            ["description"] = $"ACP checkout {session["id"]} revision {rec["revision"]}"
        };
        if (mandates != null) input["mandates"] = mandates;
        session["status"] = "complete_in_progress";
        session["updated_at"] = SpendBudget.Stamp(Now);
        session["links"] = new JsonArray();
        token.ThrowIfCancellationRequested();
        await mutation.SaveAsync(rec, Retention(rec), CancellationToken.None);

        async Task Mark(string status, string code, string text)
        {
            var line = new JsonObject { ["type"] = "error", ["code"] = code, ["content_type"] = "plain", ["content"] = text };
            if (code == "approval_required") line["resolution"] = "requires_buyer_review";
            session["messages"] = new JsonArray(line);
            session["status"] = status;
            session["updated_at"] = SpendBudget.Stamp(Now);
            await mutation.SaveAsync(rec, Retention(rec), CancellationToken.None);
        }

        JsonObject outcome;
        try
        {
            await mutation.EnsureAsync(token);
            outcome = await engine.PayGuardedAsync(who, input, mutation.EnsureAsync, token);
        }
        catch (Exception ex)
        {
            mutation.Report("payment", key, credential, ex);
            // Restore editability only with evidence that dispatch never
            // happened or failed definitively. Uncertainty stays locked.
            var prior = await engine.AttemptAsync(who, key, CompletionTool);
            if (!prior.Dispatched)
            {
                if (prior.Definitive) rec["paymentAttempt"] = checked(attempt + 1);
                session["status"] = recovering ? "ready_for_payment" : previous;
                session["updated_at"] = SpendBudget.Stamp(Now);
                await mutation.SaveAsync(rec, Retention(rec), CancellationToken.None);
            }
            token.ThrowIfCancellationRequested();
            return Error(502, "payment_engine_error", "The payment could not be processed");
        }

        var note = Text(outcome["note"]) ?? "Payment unavailable";
        switch (Text(outcome["result"]))
        {
            case "needs-approval":
                string url = Text(outcome["approvalUrl"])!;
                await Mark(recovering ? "complete_in_progress" : "pending_approval", "approval_required",
                    $"A human must approve this payment at {url}. Then retry complete with the same Idempotency-Key.");
                return new(202, View(rec), Headers: new JsonObject { ["Location"] = url });
            case "needs-reconcile":
                await Mark("complete_in_progress", "intervention_required",
                    $"The payment outcome is unknown (operation {Text(outcome["operationId"])}). Reconcile before any new payment.");
                return new(409, View(rec));
            case "declined":
                var prior = await engine.AttemptAsync(who, key, CompletionTool);
                if (prior.Definitive) rec["paymentAttempt"] = checked(attempt + 1);
                await Mark(prior.Dispatched ? "complete_in_progress" : "ready_for_payment", "payment_declined", note);
                return note.StartsWith("AP2:", StringComparison.Ordinal) ? Error(400, "ap2_mandate_rejected", note)
                    : Error(402, "payment_declined", note);
            case "failed":
                if ((bool?)outcome["definitive"] == true) rec["paymentAttempt"] = checked(attempt + 1);
                await Mark("ready_for_payment", "invalid", note);
                return Error(502, "payment_failed", note);
            case "paid":
            case "already-paid":
                break;
            default:
                return Error(502, "payment_engine_error", "The payment outcome is not known");
        }
        if (Text(outcome["receipt"]?["status"]) == "refunded")
        {
            await Mark("canceled", "payment_declined", "The payment was refunded. No order will be created.");
            return Error(409, "payment_refunded", "The payment was refunded. No order was created.");
        }
        string operation = Text(outcome["receipt"]!["operationId"])!;
        // The provider has confirmed the payment. Independently of the
        // caller's HTTP connection, retain the opaque redemption reference
        // and complete the order under the same durable operation ID.
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var remaining = deadline.Token;
        if (rec["redemption"] == null)
        {
            await mutation.EnsureAsync(CancellationToken.None);
            try
            {
                var reference = await merchant.RedeemTokenAsync(TokenInput(), remaining).AsTask().WaitAsync(remaining);
                ArgumentException.ThrowIfNullOrEmpty(reference);
                rec["redemption"] = new JsonObject { ["reference"] = reference };
                CheckSize(rec);
            }
            catch (Exception ex)
            {
                rec.Remove("redemption");
                mutation.Report("token redemption", operation, credential, ex);
                await Mark("complete_in_progress", "intervention_required",
                    $"Payment succeeded ({operation}) but the payment token could not be redeemed. Retry complete to recover.");
                return Error(500, "redemption_failed", "The payment token could not be redeemed");
            }
            await mutation.SaveAsync(rec, Retention(rec), CancellationToken.None);
        }
        if (rec["order"] == null)
        {
            await mutation.EnsureAsync(CancellationToken.None);
            try
            {
                remaining.ThrowIfCancellationRequested();
                var order = await merchant.CreateOrderAsync(Copy(session), Text(rec["redemption"]!["reference"])!,
                    operation, remaining).AsTask().WaitAsync(remaining);
                ArgumentException.ThrowIfNullOrEmpty(Text(order["id"]));
                rec["order"] = order.DeepClone();
                CheckSize(rec);
            }
            catch (Exception ex)
            {
                rec.Remove("order");
                mutation.Report("order creation", operation, credential, ex);
                await Mark("complete_in_progress", "intervention_required",
                    $"Payment succeeded ({operation}) but the order could not be created. Recover with the same Idempotency-Key.");
                return Error(500, "order_failed", "The order could not be created");
            }
        }
        session["status"] = "completed";
        session["messages"] = new JsonArray();
        session["links"] = new JsonArray();
        session["updated_at"] = SpendBudget.Stamp(Now);
        await mutation.SaveAsync(rec, Retention(rec), CancellationToken.None);
        gateway.Emit(new JsonObject { ["type"] = "tool_call", ["tool"] = CompletionTool, ["agent"] = who.Name, ["ok"] = true });
        return Ok(rec);
    }
}

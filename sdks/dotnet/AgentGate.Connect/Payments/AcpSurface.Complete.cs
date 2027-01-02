using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

public sealed partial class AcpSurface
{
    private const string CompletionTool = "acp__checkout_complete";

    // A retry can have a new HTTP key. Payment identity belongs to the
    // checkout revision and advances only after a definitive failure.
    private sealed class CheckoutAttempt(Principal caller, JsonObject record, Mutation mutation,
        string handlerId, string credential, Money total)
    {
        public Principal Caller { get; } = caller;
        public Mutation Mutation { get; } = mutation;
        public JsonObject Record { get; } = record;
        public JsonObject Session => Record["session"]!.AsObject();
        public Money Total { get; } = total;
        public string Previous { get; } = Text(record["session"]!["status"])!;
        public bool Recovering => Previous == "complete_in_progress";
        public string Key { get; } = PaymentKey(record);

        private static string PaymentKey(JsonObject record)
        {
            int attempt = (int?)record["paymentAttempt"] ?? 0;
            string revision = $"acp:{record["session"]!["id"]}:r{record["revision"]}";
            return attempt == 0 ? revision : $"{revision}:a{attempt}";
        }

        public void Advance() =>
            Record["paymentAttempt"] = checked(((int?)Record["paymentAttempt"] ?? 0) + 1);

        public AcpTokenInput TokenInput() => new(handlerId, credential, Caller.Id, Total, Copy(Session));

        public void Report(string stage, string operation, Exception error) =>
            Mutation.Report(stage, operation, credential, error);
    }

    private async Task<Reply> CompleteAsync(AgentGateway gateway, Principal who, JsonObject rec, JsonObject body,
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

        if (ReadMandates(rec, body, out var mandates) is Reply error) return error;
        var attempt = new CheckoutAttempt(who, rec, mutation, handlerId, credential, new Money(Total(session), Format));
        if (rec["redemption"] == null)
        {
            try { await merchant.ValidateTokenAsync(attempt.TokenInput(), token); }
            catch (Exception) when (!token.IsCancellationRequested)
            {
                return Error(400, "invalid_payment_token", "The payment token is invalid for this checkout");
            }
        }

        if (attempt.Recovering && HasExpired(session))
        {
            // A restart can leave the session locked even if dispatch never began.
            var prior = await engine.AttemptAsync(attempt.Caller, attempt.Key, CompletionTool, token);
            if (!prior.Dispatched)
            {
                session["status"] = "expired";
                await attempt.Mutation.SaveAsync(rec, Retention(rec), token);
                return Error(409, "session_expired", "The checkout expired before payment");
            }
        }

        var input = PaymentInput(attempt, method, mandates);
        return await PayAndFulfillAsync(gateway, attempt, input, token);
    }

    private Reply? ReadMandates(JsonObject rec, JsonObject body, out JsonObject? mandates)
    {
        mandates = null;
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
        return null;
    }

    private JsonObject PaymentInput(CheckoutAttempt attempt, string method, JsonObject? mandates)
    {
        var session = attempt.Session;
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
            ["total"] = attempt.Total.ToJson(),
            ["idempotencyKey"] = attempt.Key,
            ["tool"] = CompletionTool,
            ["method"] = method,
            ["description"] = $"ACP checkout {session["id"]} revision {attempt.Record["revision"]}"
        };
        if (mandates != null) input["mandates"] = mandates;
        return input;
    }

    private async Task<Reply> PayAndFulfillAsync(AgentGateway gateway, CheckoutAttempt attempt,
        JsonObject input, CancellationToken token)
    {
        var rec = attempt.Record;
        var session = attempt.Session;
        var mutation = attempt.Mutation;
        session["status"] = "complete_in_progress";
        session["updated_at"] = SpendBudget.Stamp(Now);
        session["links"] = new JsonArray();
        token.ThrowIfCancellationRequested();
        await mutation.SaveAsync(rec, Retention(rec), CancellationToken.None);

        JsonObject outcome;
        try
        {
            await mutation.EnsureAsync(token);
            outcome = await engine.PayGuardedAsync(attempt.Caller, input, mutation.EnsureAsync, token);
        }
        catch (Exception ex)
        {
            attempt.Report("payment", attempt.Key, ex);
            // Restore editability only with evidence that dispatch never
            // happened or failed definitively. Uncertainty stays locked.
            var prior = await engine.AttemptAsync(attempt.Caller, attempt.Key, CompletionTool);
            if (!prior.Dispatched)
            {
                if (prior.Definitive) attempt.Advance();
                session["status"] = attempt.Recovering ? "ready_for_payment" : attempt.Previous;
                session["updated_at"] = SpendBudget.Stamp(Now);
                await mutation.SaveAsync(rec, Retention(rec), CancellationToken.None);
            }
            token.ThrowIfCancellationRequested();
            return Error(502, "payment_engine_error", "The payment could not be processed");
        }

        var response = await ApplyOutcomeAsync(attempt, outcome);
        if (response != null) return response;
        string operation = Text(outcome["receipt"]!["operationId"])!;
        return await FulfillAsync(gateway, attempt, operation);
    }

    private async Task MarkAsync(CheckoutAttempt attempt, string status, string code, string text)
    {
        var session = attempt.Session;
        var line = new JsonObject { ["type"] = "error", ["code"] = code, ["content_type"] = "plain", ["content"] = text };
        if (code == "approval_required") line["resolution"] = "requires_buyer_review";
        session["messages"] = new JsonArray(line);
        session["status"] = status;
        session["updated_at"] = SpendBudget.Stamp(Now);
        await attempt.Mutation.SaveAsync(attempt.Record, Retention(attempt.Record), CancellationToken.None);
    }

    // A missing reply here means the receipt allows order fulfillment.
    private async Task<Reply?> ApplyOutcomeAsync(CheckoutAttempt attempt, JsonObject outcome)
    {
        var rec = attempt.Record;
        var note = Text(outcome["note"]) ?? "Payment unavailable";
        switch (Text(outcome["result"]))
        {
            case "needs-approval":
                string url = Text(outcome["approvalUrl"])!;
                await MarkAsync(attempt, attempt.Recovering ? "complete_in_progress" : "pending_approval", "approval_required",
                    $"A human must approve this payment at {url}. Then retry complete with the same Idempotency-Key.");
                return new(202, View(rec), Headers: new JsonObject { ["Location"] = url });
            case "needs-reconcile":
                await MarkAsync(attempt, "complete_in_progress", "intervention_required",
                    $"The payment outcome is unknown (operation {Text(outcome["operationId"])}). Reconcile before any new payment.");
                return new(409, View(rec));
            case "declined":
                var prior = await engine.AttemptAsync(attempt.Caller, attempt.Key, CompletionTool);
                if (prior.Definitive) attempt.Advance();
                await MarkAsync(attempt, prior.Dispatched ? "complete_in_progress" : "ready_for_payment", "payment_declined", note);
                return note.StartsWith("AP2:", StringComparison.Ordinal) ? Error(400, "ap2_mandate_rejected", note)
                    : Error(402, "payment_declined", note);
            case "failed":
                if ((bool?)outcome["definitive"] == true) attempt.Advance();
                await MarkAsync(attempt, "ready_for_payment", "invalid", note);
                return Error(502, "payment_failed", note);
            case "paid":
            case "already-paid":
                break;
            default:
                return Error(502, "payment_engine_error", "The payment outcome is not known");
        }
        if (Text(outcome["receipt"]?["status"]) == "refunded")
        {
            await MarkAsync(attempt, "canceled", "payment_declined", "The payment was refunded. No order will be created.");
            return Error(409, "payment_refunded", "The payment was refunded. No order was created.");
        }
        if (!JsonNode.DeepEquals(outcome["receipt"]?["total"], attempt.Total.ToJson()))
        {
            await MarkAsync(attempt, "complete_in_progress", "intervention_required",
                "The payment amount does not match the checkout total. Reconcile before fulfilling this order. Do not pay again.");
            return new(409, View(rec));
        }
        return null;
    }

    private async Task<Reply> FulfillAsync(AgentGateway gateway, CheckoutAttempt attempt, string operation)
    {
        var rec = attempt.Record;
        var session = attempt.Session;
        var mutation = attempt.Mutation;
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
                var reference = await merchant.RedeemTokenAsync(attempt.TokenInput(), remaining).AsTask().WaitAsync(remaining);
                ArgumentException.ThrowIfNullOrEmpty(reference);
                rec["redemption"] = new JsonObject { ["reference"] = reference };
                CheckSize(rec);
            }
            catch (Exception ex)
            {
                rec.Remove("redemption");
                attempt.Report("token redemption", operation, ex);
                await MarkAsync(attempt, "complete_in_progress", "intervention_required",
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
                attempt.Report("order creation", operation, ex);
                await MarkAsync(attempt, "complete_in_progress", "intervention_required",
                    $"Payment succeeded ({operation}) but the order could not be created. Recover with the same Idempotency-Key.");
                return Error(500, "order_failed", "The order could not be created");
            }
        }
        session["status"] = "completed";
        session["messages"] = new JsonArray();
        session["links"] = new JsonArray();
        session["updated_at"] = SpendBudget.Stamp(Now);
        await mutation.SaveAsync(rec, Retention(rec), CancellationToken.None);
        gateway.Emit(new JsonObject { ["type"] = "tool_call", ["tool"] = CompletionTool, ["agent"] = attempt.Caller.Name, ["ok"] = true });
        return Ok(rec);
    }
}

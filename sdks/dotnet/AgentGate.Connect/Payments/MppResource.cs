using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using static AgentGate.Connect.Payments.Mpp;

namespace AgentGate.Connect.Payments;

/// <summary>A paid MCP tool accepts the payment credential in request metadata only.</summary>
public sealed record MppTool(string Name, JsonObject InputSchema,
    Func<JsonObject, JsonObject, CancellationToken, ValueTask<JsonObject>> Deliver, string? Description = null, int? TimeoutMs = null);

/// <summary>Mount one priced text or JSON response with optional MCP delivery.</summary>
public sealed class MppResource(Mpp mpp, string path, Money price, Func<HttpRequest, JsonObject, CancellationToken, ValueTask<HttpResponseMessage>> deliver)
{
    /// <summary>GET or POST.</summary>
    public string Method { get; init; } = "GET";
    /// <summary>Short payment purpose in the challenge.</summary>
    public string? Description { get; init; }
    /// <summary>True requires a principal. False permits payment alone. Null follows host configuration.</summary>
    public bool? Auth { get; init; }
    /// <summary>Custom non-sensitive resource identity. Bind all relevant query and body values.</summary>
    public Func<HttpRequest, CancellationToken, ValueTask<JsonObject>>? Request { get; init; }
    /// <summary>Return failed for a retry or refund-review for manual action.</summary>
    public Func<Exception, JsonObject, string>? OnDeliveryFailure { get; init; }
    /// <summary>Register alongside the HTTP route, before startup.</summary>
    public MppTool? McpTool { get; init; }

    private const string Refund = "Payment accepted but delivery failed. It is under refund review - do not pay again.";
    private const string Failed = "Payment accepted but delivery failed. Retry with the same credential - no second charge.";
    private string Label => price.ToString();
    private JsonObject Amount()
    {
        var f = price.Format;
        var data = new JsonObject { ["currency"] = f.Code, ["decimals"] = f.Decimals, ["minor"] = price.Minor };
        if (f.Network != null) data["network"] = f.Network;
        return data;
    }
    private static readonly Dictionary<string, (string Type, string Detail)> Problems = new()
    {
        ["payment_required"] = ("payment-required", "Payment is required for this resource. Retry with an MPP credential."),
        ["malformed"] = ("malformed-credential", "The credential is malformed. Retry with a valid MPP credential."),
        ["invalid_challenge"] = ("invalid-challenge", "The challenge is not valid here. Retry with the challenge this resource issued."),
        ["request_mismatch"] = ("verification-failed", "The credential was issued for a different request. Retry with a credential for this exact request."),
        ["method_mismatch"] = ("verification-failed", "The credential is for another payment method. Retry with a supported method."),
        ["unsupported_method"] = ("method-unsupported", "The payment method is not supported here. Retry with a supported method."),
        ["expired"] = ("payment-expired", "The challenge expired. Retry with a fresh challenge."),
        ["verification_failed"] = ("verification-failed", "The payment could not be verified. Retry with a valid credential, or contact the operator with your receipt."),
        ["in_progress"] = ("payment-required", "The payment is already being processed. Retry with the same credential shortly - you will not be charged twice."),
    };
    private static JsonObject Problem(string code)
    {
        var p = Problems[code];
        var title = string.Join(' ', p.Type.Split('-').Select(w => char.ToUpperInvariant(w[0]) + w[1..]));
        return new() { ["type"] = "https://paymentauth.org/problems/" + p.Type, ["error"] = code, ["title"] = title, ["status"] = 402, ["detail"] = p.Detail };
    }

    private async Task Heartbeat(JsonObject verification, CancellationToken ct)
    {
        var interval = TimeSpan.FromMilliseconds(Math.Clamp(mpp.Lease.TotalMilliseconds / 3, 10, 15000));
        using var timer = new PeriodicTimer(interval);
        try
        {
            do
            {
                try { if (!await mpp.RenewAsync(verification, ct)) return; }
                catch (Exception) when (!ct.IsCancellationRequested) { /* Retry renewal on the next tick. */ }
            } while (await timer.WaitForNextTickAsync(ct));
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
    }

    private async ValueTask<(string Status, JsonObject Data)> Fulfill(JsonObject v, Func<JsonObject, ValueTask<JsonObject>> action, CancellationToken ct)
    {
        string id = S(v["challenge"]?["id"]);
        if (v["claim"] != null)
        {
            using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
            var heartbeat = Heartbeat(v, stop.Token);
            try
            {
                JsonObject payload;
                var ctx = v.DeepClone().AsObject();
                ctx["fulfillmentId"] = id;
                try { payload = await action(ctx); }
                catch (Exception error) when (!ct.IsCancellationRequested)
                {
                    var status = "failed";
                    try { if (OnDeliveryFailure != null && OnDeliveryFailure(error, ctx) != "failed") status = "refund-review"; }
                    catch { status = "refund-review"; }
                    if (await mpp.FailAsync(v, status, ct)) return (status, new());
                    return await Prior(id, ct);
                }
                if (await mpp.RecordAsync(v, payload, ct)) return ("delivered", payload);
            }
            catch (Exception) when (!ct.IsCancellationRequested) {/* Serve the durable winner below. */}
            finally { await stop.CancelAsync(); await heartbeat; }
        }
        return await Prior(id, ct);
    }

    private async ValueTask<(string, JsonObject)> Prior(string id, CancellationToken ct)
    {
        try
        {
            if (await mpp.OutcomeAsync(id, ct) is JsonObject row)
                return ((string?)row["status"] ?? "delivered", row["delivered"] as JsonObject ?? new());
        }
        catch (Exception) when (!ct.IsCancellationRequested) { }
        return ("pending", new());
    }

    private async Task Challenge(HttpContext ctx, JsonObject request, bool alt, string code, JsonObject? receipt = null)
    {
        var h = ctx.Response.Headers;
        var body = Problem(code);
        h.AccessControlExposeHeaders = "WWW-Authenticate, Payment-Receipt";
        if (receipt != null)
        {
            h["Payment-Receipt"] = EncodeReceipt(receipt);
            body["receipt"] = receipt.DeepClone();
            if (code == "verification_failed") body["detail"] = Refund;
        }
        if (code == "in_progress") h.RetryAfter = "1";
        if (receipt == null && code != "in_progress")
        {
            var c = mpp.Issue(request, description: Description ?? $"{Method} {ctx.Request.Path} for {Label}", header: alt ? Header : null);
            if (S(c["description"]).Any(ch => ch > 126))
            {
                body["description"] = S(c["description"]);
                c.Remove("description");
            }
            var raw = SerializeChallenge(c);
            h.WWWAuthenticate = raw;
            body["challenge"] = raw;
            if (code is not ("in_progress" or "expired"))
            {
                h.Vary = AgentGateway.MergeVary(h.Vary.ToString(), "Authorization, Payment-Authorization");
                body["amount"] = price.ToJson(); body["method"] = S(c["method"]);
            }
        }
        await AgentGateway.JsonAsync(ctx, body, 402);
    }
    // Match the URL query bytes used by the browser SDK. Do not decode
    // existing escapes or collapse repeated keys or empty query parameters.
    private static string Query(string? query)
    {
        if (string.IsNullOrEmpty(query) || query == "?") return "";
        var result = new StringBuilder();
        foreach (var b in Encoding.UTF8.GetBytes(query))
        {
            if (b <= 32 || b >= 127 || (char)b is '"' or '#' or '<' or '>' or '\'')
                result.Append('%').Append(b.ToString("X2", System.Globalization.CultureInfo.InvariantCulture));
            else result.Append((char)b);
        }
        return result.ToString();
    }

    private static async ValueTask<JsonObject> Identity(HttpRequest req, CancellationToken ct)
    {
        var result = new JsonObject
        {
            ["path"] = (req.PathBase + req.Path).ToUriComponent(),
            ["method"] = req.Method,
            ["query"] = Query(req.QueryString.Value)
        };
        if (req.Method == "POST")
        {
            var digest = await SHA256.HashDataAsync(req.Body, ct);
            if (req.Body.Position != 0) result["bodyHash"] = Encode(digest);
            req.Body.Position = 0;
        }
        return result;
    }

    private static bool SafeHeader(string name, string value) =>
        name.ToLowerInvariant() is not ("authorization" or "payment-authorization" or "set-cookie" or
            "proxy-authorization" or "connection" or "transfer-encoding" or "content-length" or "payment-receipt")
        && value.All(c => c is >= ' ' and <= '~' or '\t');

    private async ValueTask<JsonObject> DeliverAsync(HttpRequest request, JsonObject info)
    {
        using var response = await deliver(request, info, CancellationToken.None);
        var bytes = await response.Content.ReadAsByteArrayAsync();
        var headers = new JsonObject();
        foreach (var pair in response.Headers.Concat(response.Content.Headers))
        {
            var value = string.Join(", ", pair.Value);
            if (SafeHeader(pair.Key, value)) headers[pair.Key.ToLowerInvariant()] = value;
        }
        var result = new JsonObject { ["status"] = (int)response.StatusCode, ["headers"] = headers };
        try { result["body"] = new UTF8Encoding(false, true).GetString(bytes); }
        catch (DecoderFallbackException)
        {
            result["body"] = Convert.ToBase64String(bytes);
            result["bodyEncoding"] = "base64";
        }
        return result;
    }

    private async Task<(JsonObject Verification, string Status, JsonObject Data)> PaidAsync(
        HttpRequest request, string credential, JsonObject bound, string transport, CancellationToken beforeCapture)
    {
        var verification = await mpp.VerifyAsync(credential, bound, transport: transport, token: beforeCapture);
        var (status, result) = await Fulfill(verification, info => DeliverAsync(request, info), CancellationToken.None);
        return (verification, status, result);
    }

    private async Task Handle(HttpContext ctx, Principal user, bool required)
    {
        var req = ctx.Request;
        var h = ctx.Response.Headers;
        h.CacheControl = "private, no-store";
        if (required && user.Anonymous)
        {
            h.WWWAuthenticate = "Bearer";
            await AgentGateway.JsonAsync(ctx, new JsonObject { ["error"] = "unauthorized" }, 401);
            return;
        }
        bool alt = req.Headers.Authorization.ToString().StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase);
        var transport = alt ? Header : "Authorization";
        var value = req.Headers[transport].ToString();
        var ct = ctx.RequestAborted;
        var bound = mpp.Bind(await (Request ?? Identity)(req, ct), Amount(), user);
        if (value.Length == 0) { await Challenge(ctx, bound, alt, "payment_required"); return; }
        JsonObject v, result;
        string status;
        try
        {
            var snapshot = AgentGateway.RequestSnapshot(ctx, CancellationToken.None);
            var work = PaidAsync(snapshot.Request, value, bound, transport, ct);
            (v, status, result) = await work.WaitAsync(ct);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            var error = ex as MppException ?? new MppException("in_progress");
            await Challenge(ctx, bound, alt, error.Code, error.Receipt);
            return;
        }
        var receipt = v["receipt"]!.AsObject();
        if (status == "delivered" && result["headers"] is JsonObject headers)
            foreach (var (k, val) in headers) if (SafeHeader(k, S(val))) h[k] = S(val);
        h.CacheControl = "private, no-store";
        h["Payment-Receipt"] = EncodeReceipt(receipt);
        if (status == "delivered")
        {
            ctx.Response.StatusCode = (int?)result["status"] ?? 200;
            if (ctx.Response.StatusCode is not (204 or 205 or 304))
            {
                if (S(result["bodyEncoding"]) == "base64")
                    await ctx.Response.Body.WriteAsync(Convert.FromBase64String(S(result["body"])), ct);
                else await ctx.Response.WriteAsync(S(result["body"]), ct);
            }
            return;
        }
        if (status == "pending")
        {
            var body = Problem("in_progress"); body["receipt"] = receipt.DeepClone();
            h.RetryAfter = "1";
            await AgentGateway.JsonAsync(ctx, body, 402);
            return;
        }
        bool parked = status == "refund-review";
        await AgentGateway.JsonAsync(ctx, new JsonObject
        {
            ["receipt"] = receipt.DeepClone(),
            ["error"] = parked ? "refund_review" : "delivery_failed",
            ["detail"] = parked ? Refund : Failed
        }, 502);
    }

    private async ValueTask<JsonObject> Tool(JsonObject args, CallContext call)
    {
        if ((Auth ?? call.Gateway.HasIdentity) && call.Principal.Anonymous)
            return Fault(-32001, "Authentication required", new JsonObject());
        var t = McpTool!;
        var terms = mpp.Bind(new JsonObject { ["tool"] = t.Name, ["argumentsHash"] = Digest(Arguments.SignedJson(args)) }, Amount(), call.Principal);
        static JsonObject Fault(int code, string message, JsonObject data) => new()
        {
            ["content"] = new JsonArray(),
            ["error"] = new JsonObject { ["code"] = code, ["message"] = message, ["data"] = data }
        };
        string credential = S(call.Meta?["org.paymentauth/credential"]);
        if (credential.Length == 0)
        {
            var challenge = mpp.Issue(terms, description: $"One-time {t.Name} for {Label}");
            return Fault(-32042, "Payment Required", new() { ["challenge"] = SerializeChallenge(challenge), ["method"] = S(challenge["method"]), ["amount"] = price.ToJson() });
        }
        var ct = call.Cancellation;
        JsonObject v;
        try { v = await mpp.VerifyAsync(credential, terms, transport: "Authorization", token: ct); }
        catch (Exception e) when (!ct.IsCancellationRequested)
        {
            var err = e as MppException ?? new("in_progress");
            if (err.Code == "in_progress" || err.Receipt != null)
            {
                var pending = new JsonObject
                {
                    ["error"] = err.Code,
                    ["detail"] = err.Code == "in_progress"
                    ? Problems["in_progress"].Detail : Refund
                };
                if (err.Receipt != null) pending["receipt"] = err.Receipt.DeepClone();
                return Fault(err.Code == "in_progress" ? -32603 : -32043, "Payment status", pending);
            }
            var challenge = mpp.Issue(terms);
            var detail = err.Receipt != null && err.Code == "verification_failed" ? Refund : Problems[err.Code].Detail;
            return Fault(-32043, "Payment verification failed", new()
            {
                ["challenge"] = SerializeChallenge(challenge),
                ["method"] = S(challenge["method"]),
                ["error"] = err.Code,
                ["detail"] = detail
            });
        }
        var (status, data) = await Fulfill(v, info => t.Deliver(args, info, CancellationToken.None), CancellationToken.None);
        string reference = S(v["receipt"]?["reference"]);
        var text = status switch
        {
            "delivered" => $"Paid {Label}; receipt {reference}.",
            "refund-review" => $"Payment accepted ({reference}) but delivery failed; it is under refund review - do not pay again.",
            "failed" => $"Payment accepted ({reference}) but delivery failed. Retry with the same credential - no second charge.",
            _ => $"Payment accepted ({reference}); delivery is still in progress elsewhere. Retry with the same credential - no second charge."
        };
        var result = status == "delivered" ? data.DeepClone().AsObject() : new JsonObject { ["isError"] = true };
        result["content"] ??= new JsonArray(new JsonObject { ["type"] = "text", ["text"] = text });
        result["_meta"] = new JsonObject { ["org.paymentauth/receipt"] = v["receipt"]!.DeepClone() };
        return result;
    }
    /// <summary>Register before the first request.</summary>
    public void Mount(AgentGateway gateway)
    {
        if (Method is not ("GET" or "POST")) throw new ArgumentException("MPP expects GET or POST");
        if (mpp.Simulated && !gateway.AllowsSandbox)
            throw new InvalidOperationException("Sandbox MPP requires a loopback host or AGENTGATE_ALLOW_SANDBOX=1.");
        var required = Auth ?? gateway.HasIdentity;
        gateway.Route(Method, path, (ctx, who) => Handle(ctx, who, required), Auth != false);
        if (McpTool is { } t) gateway.Tool(new(t.Name, t.Description ?? Description ?? "A one-time paid tool (MPP).", t.InputSchema, Tool, Public: true, TimeoutMs: t.TimeoutMs));
    }
}

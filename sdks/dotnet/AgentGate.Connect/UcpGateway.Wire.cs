using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

public sealed partial class UcpGateway
{
    private const int BodyLimit = 256 * 1024;
    private static readonly object WireBytes = new();
    private static readonly Regex Mime = new("\\Aapplication/json(?:\\s*;\\s*charset\\s*=\\s*(?:\"utf-8\"|utf-8))?\\z",
        RegexOptions.IgnoreCase | RegexOptions.NonBacktracking | RegexOptions.CultureInvariant);
    private static readonly Regex AgentHeader = new("\\Aprofile=\"([^\"\\\\\\s]+)\"\\z", RegexOptions.NonBacktracking);
    private static readonly Regex ResourceId = new(@"\A[a-zA-Z0-9_~-][a-zA-Z0-9._~-]{0,255}\z");
    private static string? Platform(IHeaderDictionary h) => AgentHeader.Match(h["UCP-Agent"].ToString()) is { Success: true } m ? m.Groups[1].Value : null;
    private static bool Uuid(string? value) => GatewaySchema.Uuid(value);
    private static UcpError Bad() => new(400, "invalid_request", "Invalid UCP request");
    private static (UcpError, JsonObject) Failure(Exception ex)
    {
        var e = ex as UcpError;
        if (e is not { Status: >= 200 and <= 599 }) e = new UcpError(500, "internal_error", "Internal error");
        return (e, new JsonObject
        {
            ["ucp"] = new JsonObject { ["version"] = Version, ["status"] = "error" },
            ["messages"] = new JsonArray(new JsonObject { ["type"] = "error", ["severity"] = "unrecoverable", ["code"] = e.Code, ["content"] = e.Message })
        });
    }
    private static async Task<(byte[], JsonObject)> ReadAsync(HttpContext c, bool json)
    {
        var r = c.Request; var h = r.Headers;
        if (json && !Mime.IsMatch(h.ContentType.ToString()) || h.ContainsKey("Content-Encoding") &&
                !string.Equals(h.ContentEncoding.ToString(), "identity", StringComparison.OrdinalIgnoreCase))
            throw new UcpError(415, "invalid_request", "Expected uncompressed UTF-8 application/json");
        static UcpError Large() => new(413, "request_too_large", "UCP body exceeds 256 KiB");
        long? declared = null;
        if (h.ContainsKey("Content-Length"))
        {
            var raw = h["Content-Length"].ToString();
            if (raw.Length == 0 || !raw.All(char.IsAsciiDigit)) throw Bad();
            if (!long.TryParse(raw, out var n) || n > BodyLimit) throw Large();
            declared = n;
        }
        using var timer = CancellationTokenSource.CreateLinkedTokenSource(c.RequestAborted);
        timer.CancelAfter(10000);
        try
        {
            using var data = new MemoryStream();
            byte[] buf = new byte[8192];
            for (; ; )
            {
                var n = await r.Body.ReadAsync(buf, timer.Token);
                if (n == 0) break;
                if (!json) throw Bad();
                if (data.Length + n > BodyLimit) throw Large();
                if (data.Length + n > declared) throw Bad();
                data.Write(buf, 0, n);
            }
            if (declared.HasValue && data.Length != declared) throw Bad();
            if (!json) return ([], new());
            var bytes = data.ToArray();
            var j = JsonNode.Parse(bytes, documentOptions: new() { AllowDuplicateProperties = false, MaxDepth = 48 }) as JsonObject ?? throw Bad();
            static void CheckNode(JsonNode? node)
            {
                if (node is JsonObject map) foreach (var x in map) CheckNode(x.Value);
                else if (node is JsonArray items) foreach (var item in items) CheckNode(item);
                else if (node?.GetValueKind() == JsonValueKind.Number && !double.IsFinite(node.GetValue<double>())) throw Bad();
                else if (node?.GetValueKind() == JsonValueKind.String) _ = node.GetValue<string>();
            }
            CheckNode(j);
            return (bytes, j);
        }
        catch (OperationCanceledException) when (!c.RequestAborted.IsCancellationRequested)
        {
            throw new UcpError(408, "request_timeout", "UCP body read timed out");
        }
        catch (UcpError) { throw; }
        catch (Exception e) when (e is JsonException or IOException or InvalidOperationException or ArgumentException) { throw Bad(); }
    }

    private async ValueTask<JsonObject> ExecuteAsync(Operation op, JsonObject env, HttpContext c, string transport,
        string platform, string? key, string? id, byte[] raw, JsonObject body, CancellationToken token)
    {
        HashSet<string> allowed = [];
        if (env["payment_handlers"] is JsonObject selected)
            foreach (var (_, group) in selected) foreach (var h in group!.AsArray()) allowed.Add(Str(h!["id"])!);
        if (op.Capability == "checkout" && (body["payment"] as JsonObject)?["instruments"] is JsonArray values)
            foreach (var item in values)
                if (item is not JsonObject inst || Str(inst["handler_id"]) is not string handler || !allowed.Contains(handler))
                    throw new UcpError(400, "payment_handler_unsupported", "No matching payment handler");
        if (op.Mutation && !Uuid(key) || op.Path.Contains("{id}") && !ResourceId.IsMatch(id ?? "")) throw Bad();
        token.ThrowIfCancellationRequested();
        JsonObject data;
        if (op.Capability.StartsWith("catalog.", StringComparison.Ordinal)) data = await CatalogAsync(op, body, token);
        else
        {
            var r = c.Request;
            var req = new UcpRequest(op.Name, platform, transport, r.Method, site + Target(c),
                r.Headers.ToDictionary(x => x.Key, x => x.Value.ToString(), StringComparer.OrdinalIgnoreCase),
                raw.ToArray(), body, id, key);
            data = await CommerceAsync(op, req, allowed, token);
        }
        data["ucp"] = env;
        return data;
    }
    private async ValueTask<JsonObject> ToolAsync(Operation op, JsonObject args, CallContext call)
    {
        try
        {
            var meta = args["meta"]!;
            var platform = Str(meta["ucp-agent"]!["profile"])!;
            var key = Str(meta["idempotency-key"]);
            var h = call.Http.Request.Headers;
            if (call.Http.Items[WireBytes] is not byte[] raw || h.ContainsKey("UCP-Agent") && Platform(h) != platform ||
               h.ContainsKey("Idempotency-Key") && h["Idempotency-Key"].ToString() != key) throw Bad();
            return await ExecuteAsync(op, Negotiate(platform, "mcp", op.Capability), call.Http, "mcp", platform, key, Str(args["id"]),
                raw, op.Body == null ? new() : args[op.Body]!.AsObject(), call.Cancellation);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !call.Cancellation.IsCancellationRequested)
        {
            var (e, data) = Failure(ex);
            if (e.Status == 200) return data;
            return new JsonObject
            {
                ["content"] = new JsonArray(),
                ["error"] = new JsonObject
                {
                    ["code"] = e.Status >= 500 ? -32603 : -32602,
                    ["message"] = e.Message,
                    ["data"] = data
                }
            };
        }
    }
    private static string Target(HttpContext c)
    {
        var originForm = c.Features.Get<IHttpRequestFeature>()?.RawTarget;
        return originForm?.StartsWith('/') == true ? originForm :
             c.Request.PathBase.Value + c.Request.Path.Value + c.Request.QueryString.Value;
    }
    /// <summary>ASP.NET Core request delegate for /.well-known/ucp and /ucp/*.</summary>
    public async Task HandleAsync(HttpContext c)
    {
        var r = c.Request; var h = r.Headers; var response = c.Response;
        response.Headers.CacheControl = "private, no-store";
        Task Reply(int code, string text, string? allow = null)
        {
            if (allow != null) response.Headers.Allow = allow;
            return JsonAsync(c, new JsonObject { ["error"] = text }, code);
        }
        try
        {
            if (!r.Host.HasValue || r.Scheme + "://" + r.Host.Value!.ToLowerInvariant() != site || h.Host.Count != 1) { await Reply(403, "forbidden"); return; }
            var path = Target(c).Split('?', 2)[0];
            if (path == "/.well-known/ucp")
            {
                if (r.Method is not ("GET" or "HEAD")) { await Reply(405, "method_not_allowed", "GET, HEAD"); return; }
                response.Headers.CacheControl = "public, max-age=300"; response.Headers.AccessControlAllowOrigin = "*";
                response.Headers.XContentTypeOptions = "nosniff";
                await JsonAsync(c, profile); return;
            }
            if (h.ContainsKey("Authorization") && h.ContainsKey("X-API-Key")) throw Bad();
            foreach (var k in new[]{"Origin","Authorization","X-API-Key","UCP-Agent","Signature","Request-Id","Idempotency-Key",
                "Content-Length","Content-Type","Content-Encoding"}) if (h[k].Count > 1) throw Bad();
            if (h.ContainsKey("Origin") && h.Origin.ToString() != site) { await Reply(403, "forbidden"); return; }
            if (path == "/ucp/mcp")
            {
                if (r.Method == "OPTIONS") { await mcp.HandleAsync(c); return; }
                if (r.Method != "POST") { await Reply(405, "method_not_allowed", "POST, OPTIONS"); return; }
                var (bytes, message) = await ReadAsync(c, true);
                if (Str(message["method"]) == "tools/call" && Str(message["id"]) == null &&
                    (message["id"] is not JsonValue v || !v.TryGetValue<double>(out var n) || Math.Truncate(n) != n || Math.Abs(n) >= 9007199254740992)) throw Bad();
                var body = r.Body;
                using var copy = new MemoryStream(bytes, writable: false);
                c.Items[WireBytes] = bytes;
                Task Clean()
                {
                    if (response.Headers.TryGetValue("Mcp-Session-Id", out var session))
                    {
                        mcp.Close(session.ToString());
                        response.Headers.Remove("Mcp-Session-Id");
                    }
                    response.Headers.CacheControl = "private, no-store"; return Task.CompletedTask;
                }
                response.OnStarting(Clean);
                r.Body = copy;
                try { await mcp.HandleAsync(c); if (!response.HasStarted) await Clean(); }
                finally { r.Body = body; c.Items.Remove(WireBytes); }
                return;
            }
            List<string> methods = [];
            foreach (var op in operations)
            {
                var m = op.Pattern.Match(path);
                if (!m.Success) continue;
                if (r.Method != op.Method) { methods.Add(op.Method); continue; }
                var platform = Platform(h);
                if (platform == null || !Uuid(h["Request-Id"].ToString())) throw Bad();
                var env = Negotiate(platform, "rest", op.Capability);
                var key = h.TryGetValue("Idempotency-Key", out var header) ? header.ToString() : null;
                if (op.Mutation && !Uuid(key)) throw Bad();
                var (raw, data) = await ReadAsync(c, op.Body != null);
                var result = await ExecuteAsync(op, env, c, "rest", platform, key, m.Groups.Count > 1 ? m.Groups[1].Value : null, raw, data, c.RequestAborted);
                await JsonAsync(c, result, op.Name.StartsWith("create_", StringComparison.Ordinal) ? 201 : 200);
                return;
            }
            if (methods.Count > 0) await Reply(405, "method_not_allowed", string.Join(", ", methods)); else await Reply(404, "not_found");
        }
        catch (OperationCanceledException) when (c.RequestAborted.IsCancellationRequested)
        {
            if (!response.HasStarted) throw;
            c.Abort();
        }
        catch (Exception ex) when (!response.HasStarted)
        {
            var (e, doc) = Failure(ex);
            await JsonAsync(c, doc, e.Status);
        }
    }
}

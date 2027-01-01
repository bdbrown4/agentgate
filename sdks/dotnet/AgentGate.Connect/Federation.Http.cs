using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

public static partial class Federation
{
    private static readonly HttpClient Direct = OutboundHttp.Client();
    private static readonly HttpClient Restricted = PublicHttps.Create();
    private sealed class BlockedException : Exception;
    private static async Task<bool> Allow(FederationControls controls, CancellationToken token)
    {
        if (controls.Check == null) return controls.Enabled ?? true;
        try { return await Task.Run(async () => await controls.Check(token), token).WaitAsync(token); }
        catch when (!token.IsCancellationRequested) { return false; }
    }
    private static async Task<bool> StartAsync(Peer[] peers, CancellationToken parent)
    {
        var c = peers[0].Policy;
        if (c.Check == null && c.Enabled == null) return true;
        var start = Stopwatch.GetTimestamp();
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(parent);
        cts.CancelAfter(Math.Min(10000, peers.Min(p => p.Spec.TimeoutMs ?? 10000)));
        string outcome;
        try { outcome = await Allow(c, cts.Token) ? "allowed" : "blocked"; }
        catch (OperationCanceledException) { outcome = "timeout"; }
        foreach (var p in peers)
        {
            p.Switched(outcome);
            if (outcome != "allowed") p.Observe("startup", outcome, start);
        }
        return outcome == "allowed";
    }

    internal sealed partial class Peer
    {
        private const int Maximum = 4 << 20;
        private static readonly UTF8Encoding Utf8 = new(false, true);
        private static readonly HashSet<string> Reserved = new(StringComparer.OrdinalIgnoreCase){
            "host","connection","content-length","transfer-encoding","cookie","proxy-authorization",
            "mcp-session-id","mcp-protocol-version","mcp-method","mcp-name","a2a-version","accept","content-type"};
        internal void Switched(string outcome) => Update(r => r["lastSwitch"] = new JsonObject
        {
            ["outcome"] = outcome,
            ["at"] = FederationInventory.Stamp()
        });
        internal void Observe(string operation, string outcome, long start)
        {
            long ms = (long)Stopwatch.GetElapsedTime(start).TotalMilliseconds;
            if (operation != "startup") Update(r => r["lastExchange"] = new JsonObject
            {
                ["operation"] = operation,
                ["outcome"] = outcome,
                ["durationMs"] = ms,
                ["at"] = FederationInventory.Stamp()
            });
            if (Policy.OnEvent is { } sink)
            {
                JsonObject e = new()
                {
                    ["protocol"] = Protocol,
                    ["namespace"] = Spec.Namespace,
                    ["operation"] = operation,
                    ["outcome"] = outcome,
                    ["durationMs"] = ms
                };
                _ = Task.Run(() => { try { sink(e); } catch { /* Monitoring is best effort. */ } });
            }
        }
        private async Task AuthorizeAsync(CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            if (Policy.Check == null && Policy.Enabled == null) return;
            var allowed = await Allow(Policy, token);
            token.ThrowIfCancellationRequested();
            Switched(allowed ? "allowed" : "blocked");
            if (!allowed) throw new BlockedException();
        }

        // Read until the matching reply. A stream may remain open indefinitely after the response.
        private static async Task<JsonObject> ReadAsync(HttpResponseMessage response, string? id, CancellationToken token)
        {
            var media = OutboundHttp.MediaType(response);
            var sse = media == "text/event-stream" && id != null;
            Check((sse || media == "application/json" || media.EndsWith("+json", StringComparison.Ordinal))
                && response.Content.Headers.ContentLength is null or <= Maximum);
            JsonObject? Decode(string data)
            {
                var doc = JsonNode.Parse(DisplayText.RepairRemoteJson(data.TrimStart('\uFEFF')),
                    documentOptions: new() { MaxDepth = 256, AllowDuplicateProperties = false }) as JsonObject ?? throw Invalid();
                if (id == null) return doc;
                if (sse && Str(doc["id"]) != id) return null;
                Check(Str(doc["id"]) == id && Str(doc["jsonrpc"]) == "2.0" && !doc.ContainsKey("error"));
                return doc["result"] as JsonObject ?? throw Invalid();
            }
            using var stream = await response.Content.ReadAsStreamAsync(token);
            byte[] buffer = new byte[16384];
            using var line = new MemoryStream();
            StringBuilder frame = new();
            int total = 0;
            bool cr = false;
            JsonObject? Flush()
            {
                var text = Utf8.GetString(line.GetBuffer(), 0, (int)line.Length);
                line.SetLength(0);
                if (text == "data" || text.StartsWith("data:", StringComparison.Ordinal))
                    frame.Append(text.Length > 5 ? text[(text[5] == ' ' ? 6 : 5)..] : "").Append('\n');
                else if (text.Length == 0 && frame.Length != 0)
                {
                    var raw = frame.ToString(); frame.Clear();
                    if (raw.Length > 1) return Decode(raw);
                }
                return null;
            }
            while (true)
            {
                int n = await stream.ReadAsync(buffer, token);
                if (n == 0) break;
                total += n; Check(total <= Maximum);
                if (!sse) { line.Write(buffer, 0, n); continue; }
                for (int j = 0; j < n; ++j)
                {
                    var b = buffer[j];
                    if (cr && b == 10) { cr = false; continue; }
                    cr = b == 13;
                    if (cr || b == 10) { if (Flush() is { } item) return item; }
                    else line.WriteByte(b);
                }
            }
            if (sse) return Flush() ?? Flush() ?? throw Invalid();
            return Decode(Utf8.GetString(line.GetBuffer(), 0, (int)line.Length)) ?? throw Invalid();
        }
        private sealed record Reply(JsonObject? Result, string? Session);

        private async Task<Reply> DispatchAsync(string operation, JsonObject? args, Dictionary<string, string>? headers, CancellationToken token)
        {
            var method = operation switch { "card" => HttpMethod.Get, "close" => HttpMethod.Delete, _ => HttpMethod.Post };
            using var req = new HttpRequestMessage(method, operation == "card" ? Card : Url);
            string? id = null;
            if (method == HttpMethod.Post)
            {
                req.Headers.Accept.ParseAdd("application/json, text/event-stream");
                var body = new JsonObject { ["jsonrpc"] = "2.0", ["method"] = operation, ["params"] = args?.DeepClone() };
                if (operation != "notifications/initialized") body["id"] = id = Guid.NewGuid().ToString();
                req.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
            }
            if (method == HttpMethod.Get) req.Headers.Accept.ParseAdd("application/json");
            if (Spec.Headers is { } service)
            {
                await AuthorizeAsync(token);
                var values = await Task.Run(async () => await service(token), token).WaitAsync(token);
                foreach (var (key, value) in values)
                    if (!Reserved.Contains(key) && !key.StartsWith("Mcp-Param-", StringComparison.OrdinalIgnoreCase))
                        OutboundHttp.AddHeader(req, key, value);
            }
            if (headers != null) foreach (var h in headers) OutboundHttp.AddHeader(req, h.Key, h.Value);
            OutboundHttp.Prepare(req);
            await AuthorizeAsync(token);
            var client = Policy.AllowedOrigins == null ? Direct : Restricted;
            using var reply = Spec.Send is { } custom ? await custom(req, token) :
                await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, token);
            Check(reply.IsSuccessStatusCode || operation == "close" && reply.StatusCode == System.Net.HttpStatusCode.MethodNotAllowed);
            var document = operation is "close" or "notifications/initialized" ? null : await ReadAsync(reply, id, token);
            return new(document, reply.Headers.TryGetValues("mcp-session-id", out var ids) ? ids.Single() : null);
        }
        private async Task<Reply> ExchangeAsync(string operation, JsonObject? args, Dictionary<string, string>? headers, CancellationToken parent, Func<bool>? timedOut = null)
        {
            var start = Stopwatch.GetTimestamp();
            using var ttl = CancellationTokenSource.CreateLinkedTokenSource(parent);
            int ms = Spec.TimeoutMs ?? 10000;
            ttl.CancelAfter(operation == "close" ? Math.Min(ms, 1500) : ms);
            var outcome = "ok";
            try
            {
                var token = ttl.Token;
                // Bound custom bindings too, including providers that ignore cancellation.
                return await Task.Run(() => DispatchAsync(operation, args, headers, token), token).WaitAsync(token);
            }
            catch (Exception ex)
            {
                outcome = timedOut?.Invoke() == true ? "timeout" : parent.IsCancellationRequested ? "cancelled" :
                    ttl.IsCancellationRequested ? "timeout" : ex is BlockedException || ex.InnerException is InvalidDataException ? "blocked" : "failed";
                if (ex is OutboundHttp.InvalidHeader) throw;
                throw new InvalidOperationException("Federation request failed for " + Spec.Namespace);
            }
            finally { Observe(operation, outcome, start); }
        }
    }
}

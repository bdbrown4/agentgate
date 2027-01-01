using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace AgentGate.Connect;

public sealed partial class AgentGateway
{
    private const string ProtocolKey = "io.modelcontextprotocol/protocolVersion",
        CapabilitiesKey = "io.modelcontextprotocol/clientCapabilities", ServerInfoKey = "io.modelcontextprotocol/serverInfo";
    private readonly object sessionLock = new();
    private long sessionSequence;
    private sealed record Session(string Owner, string? Group, string Version)
    {
        internal int Requests;
        internal DateTime LastUsed;
        internal long Sequence;
        internal readonly List<Channel<string>> Streams = [];
    }
    private readonly Dictionary<string, Session> sessions = [];
    private readonly Dictionary<McpCallKey, HashSet<CancellationTokenSource>> activeCalls = [];
    private readonly object callLock = new();

    private static JsonObject RpcError(JsonNode? id, int code, string message, JsonObject? data = null)
    {
        var err = new JsonObject { ["code"] = code, ["message"] = message };
        if (data != null) err["data"] = data;
        return new() { ["jsonrpc"] = "2.0", ["id"] = id?.DeepClone(), ["error"] = err };
    }
    private static JsonObject Result(JsonNode? id, JsonObject value) =>
        new() { ["jsonrpc"] = "2.0", ["id"] = id?.DeepClone(), ["result"] = value };
    private static JsonArray TextContent(string text) => new(new JsonObject { ["type"] = "text", ["text"] = text });
    private static JsonObject Failed(string text) => new() { ["isError"] = true, ["content"] = TextContent(text) };
    private static JsonNode? Id(JsonObject? body) => body?["id"]?.GetValueKind() is JsonValueKind.Number or JsonValueKind.String
        ? body["id"] : null;
    private static bool CountableId(JsonObject? body) =>
        Id(body) is JsonValue id && (id.GetValueKind() == JsonValueKind.String ||
            id.TryGetValue<double>(out var n) && n == Math.Truncate(n) && Math.Abs(n) <= 9_007_199_254_740_991d);
    private static string DecodeName(string name)
    {
        if (name.Length < 11 || !name.StartsWith("=?base64?", StringComparison.Ordinal) || !name.EndsWith("?=", StringComparison.Ordinal))
            return name;
        try { return Encoding.UTF8.GetString(Convert.FromBase64String(name[9..^2])); }
        catch (FormatException) { return ""; }
    }

    /// <summary>Snapshot active MCP session ids for sending notifications to a specific connection.</summary>
    public string[] SessionIds() { lock (sessionLock) return [.. sessions.Keys]; }

    /// <summary>Send a JSON-RPC notification to active legacy SSE streams. A slow reader cannot block other streams.</summary>
    public bool Send(string sessionId, JsonObject message)
    {
        var text = "event: message\ndata: " + message.ToJsonString() + "\n\n";
        lock (sessionLock)
        {
            if (!sessions.TryGetValue(sessionId, out var session)) return false;
            foreach (var stream in session.Streams)
                if (!stream.Writer.TryWrite(text)) stream.Writer.TryComplete();
            return true;
        }
    }

    /// <summary>Send a notification to each active MCP session.</summary>
    public void Broadcast(JsonObject message)
    {
        foreach (var key in SessionIds()) Send(key, message);
    }

    /// <summary>Close a legacy session and finish its streams.</summary>
    public bool Close(string sessionId)
    {
        lock (sessionLock)
        {
            if (!sessions.Remove(sessionId, out var session)) return false;
            foreach (var stream in session.Streams) stream.Writer.TryComplete();
            return true;
        }
    }

    private string? StartSession(Principal p, string protocol)
    {
        var key = Guid.NewGuid().ToString();
        lock (sessionLock)
        {
            var now = DateTime.UtcNow;
            var cutoff = now.AddHours(-1);
            foreach (var item in sessions.Where(s => s.Value.Requests == 0 && s.Value.LastUsed < cutoff).ToArray())
                sessions.Remove(item.Key);
            var group = p.Anonymous ? null : p.Id;
            if (sessions.Count >= options.MaxSessions ||
                sessions.Values.Count(s => s.Group == group) >= options.MaxSessionsPerPrincipal)
            {
                var idle = sessions.Where(s => s.Value.Group == group && s.Value.Requests == 0)
                    .OrderBy(s => s.Value.Sequence).FirstOrDefault();
                if (idle.Key == null) return null;
                sessions.Remove(idle.Key);
            }
            sessions[key] = new(p.Anonymous ? Principal.Guest(key).Id : p.Id, group, protocol)
            { LastUsed = now, Sequence = ++sessionSequence };
        }
        return key;
    }

    private static void StreamHeaders(HttpContext c)
    {
        if (c.Response.HasStarted) return;
        c.Response.ContentType = "text/event-stream";
        c.Response.Headers.CacheControl = "no-cache";
    }
    private static async Task FrameAsync(HttpContext c, JsonNode payload)
    {
        StreamHeaders(c);
        await c.Response.WriteAsync("event: message\ndata: " + payload.ToJsonString() + "\n\n", c.RequestAborted);
        await c.Response.Body.FlushAsync(c.RequestAborted);
    }

    private async Task ChannelAsync(HttpContext c, Principal p, string sid, Session? session, bool modern)
    {
        if (modern) { c.Response.StatusCode = 405; return; }
        if (c.Request.Method == "DELETE" && p.Anonymous)
        {
            c.Response.Headers.Allow = "GET, POST";
            c.Response.StatusCode = 405;
            return;
        }
        var sse = Preference(c.Request.Headers.Accept, "text/event-stream");
        if (c.Request.Method == "GET" && (sid == "" || sse.Q == 0 || !sse.Explicit))
        {
            await JsonAsync(c, RpcError(null, -32600, "Session id and text/event-stream required"), 400);
            return;
        }
        if (session == null) { await JsonAsync(c, RpcError(null, -32001, "Session not found"), 404); return; }
        if (c.Request.Method == "DELETE")
        {
            Close(sid);
            c.Response.StatusCode = 204;
            return;
        }
        var stopping = c.RequestServices?.GetService<IHostApplicationLifetime>()?.ApplicationStopping ?? default;
        using var shutdown = stopping.Register(() =>
        {
            foreach (string id in SessionIds()) Close(id);
        });
        var queue = Channel.CreateBounded<string>(64);
        lock (sessionLock)
        {
            if (session.Streams.Count >= 5 || !sessions.ContainsKey(sid)) { c.Response.StatusCode = 400; return; }
            session.Streams.Add(queue);
        }
        try
        {
            StreamHeaders(c);
            await c.Response.WriteAsync(": connected\n\n", c.RequestAborted);
            await c.Response.Body.FlushAsync(c.RequestAborted);
            while (!c.RequestAborted.IsCancellationRequested)
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(c.RequestAborted);
                timeout.CancelAfter(TimeSpan.FromSeconds(15));
                string line;
                try { line = await queue.Reader.ReadAsync(timeout.Token); }
                catch (ChannelClosedException) { break; }
                catch (OperationCanceledException) when (!c.RequestAborted.IsCancellationRequested) { line = ": ping\n\n"; }
                await c.Response.WriteAsync(line, c.RequestAborted);
                await c.Response.Body.FlushAsync(c.RequestAborted);
            }
        }
        finally
        {
            lock (sessionLock) session.Streams.Remove(queue);
        }
    }

    private async Task McpAsync(HttpContext c, Principal p)
    {
        var h = c.Request.Headers;
        var sid = h["Mcp-Session-Id"].ToString();
        var version = h["Mcp-Protocol-Version"].ToString();
        Session? session;
        lock (sessionLock)
        {
            sessions.TryGetValue(sid, out session);
            if (session?.Owner != p.Id) session = null;
            if (session != null)
            {
                session.Requests++;
                session.LastUsed = DateTime.UtcNow;
                session.Sequence = ++sessionSequence;
            }
        }
        try { await DispatchMcpAsync(c, p, sid, version, session); }
        finally
        {
            if (session != null) lock (sessionLock)
            {
                session.Requests--;
                session.LastUsed = DateTime.UtcNow;
                session.Sequence = ++sessionSequence;
            }
        }
    }

    private async Task DispatchMcpAsync(HttpContext c, Principal p, string sid, string version, Session? session)
    {
        var h = c.Request.Headers;
        if (c.Request.Method != "POST")
        {
            await ChannelAsync(c, p, sid, session, string.CompareOrdinal(version, Current) >= 0);
            return;
        }
        JsonNode? raw;
        try { raw = await ReadJsonAsync(c.Request.Body, c.RequestAborted); }
        catch (JsonException) { await JsonAsync(c, RpcError(null, -32700, "Parse error"), 400); return; }
        var body = raw as JsonObject;
        var id = Id(body);
        var parameters = body?["params"] as JsonObject ?? new();
        var meta = parameters["_meta"] as JsonObject ?? new();
        var mv = Str(meta[ProtocolKey]);
        var method = Str(body?["method"]);
        var modern = string.CompareOrdinal(version == "" ? mv : version, Current) >= 0;
        Task Bad(int code, string reason) => JsonAsync(c, RpcError(id, code, reason), 400);
        if (!modern && sid != "" && session == null)
        {
            await JsonAsync(c, RpcError(null, -32001, "Session not found"), 404);
            return;
        }
        if (version != "" && !versions.Contains(version))
        {
            if (modern) await JsonAsync(c, RpcError(id, -32022, "Unsupported protocol version",
                new() { ["supported"] = Strings(versions), ["requested"] = version }), 400);
            else await Bad(-32600, "Unsupported MCP-Protocol-Version: " + version);
            return;
        }
        if (modern)
        {
            if (version == "") { await Bad(-32020, "MCP-Protocol-Version header is required"); return; }
            if (mv == null || meta[CapabilitiesKey] is not JsonObject)
            {
                await Bad(-32602, "Missing protocol version or client capabilities");
                return;
            }
            if (version != mv || string.IsNullOrEmpty(method) || method != h["Mcp-Method"].ToString())
            {
                await Bad(-32020, "Protocol or method header mismatch");
                return;
            }
            var key = method switch { "tools/call" or "prompts/get" => "name", "resources/read" => "uri", _ => null };
            if (key != null && parameters.ContainsKey(key) && (h["Mcp-Name"].Count == 0 ||
                DecodeName(h["Mcp-Name"].ToString()) != Str(parameters[key])))
            {
                await Bad(-32020, "Mcp-Name header mismatch");
                return;
            }
        }
        var accept = h.Accept.ToString() is { Length: > 0 } media ? media : "application/json";
        var sse = Preference(accept, "text/event-stream");
        var rpc = Preference(accept, "application/json");
        c.Response.Headers.Vary = MergeVary(c.Response.Headers.Vary.ToString(), "Accept");
        if (sse.Q == 0 && rpc.Q == 0)
        {
            await JsonAsync(c, RpcError(id, -32000, "Accept must allow application/json or text/event-stream"), 406);
            return;
        }
        var stream = sse.Q > rpc.Q || sse.Q == rpc.Q && sse.Explicit && meta.ContainsKey("progressToken");
        JsonNode? response;
        if (raw is JsonArray batch)
        {
            if (version != "" && session != null && version != session.Version) { await Bad(-32600, "Version does not match session"); return; }
            if (batch.Count is 0 or > 256 || string.CompareOrdinal(session?.Version ?? version, "2025-06-18") >= 0)
                response = RpcError(null, -32600, "Invalid or unsupported batch");
            else
            {
                var replies = new JsonArray();
                foreach (var item in batch)
                {
                    var request = new McpRequest(c, p, sid, item as JsonObject, modern: false, progress: false);
                    if (await HandleRpcAsync(request) is { } value) replies.Add(value);
                }
                response = replies.Count == 0 ? null : replies;
            }
        }
        else
        {
            var progress = stream && meta.ContainsKey("progressToken");
            response = await HandleRpcAsync(new McpRequest(c, p, sid, body, modern, progress));
        }
        c.RequestAborted.ThrowIfCancellationRequested();
        if (response == null)
        {
            if (!c.Response.HasStarted) c.Response.StatusCode = 202;
        }
        else if (stream && response is JsonArray list)
            foreach (var reply in list) await FrameAsync(c, reply!);
        else if (stream) await FrameAsync(c, response);
        else await JsonAsync(c, response);
    }
}

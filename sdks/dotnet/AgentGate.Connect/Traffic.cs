using Microsoft.AspNetCore.Http;
using System.Text.Json.Serialization;

namespace AgentGate.Connect;

/// <summary>A fixed-label UTC-hour total. Count is always one for a sink event.</summary>
public sealed record AgentCount(
    [property: JsonPropertyName("hour")] long Hour,
    [property: JsonPropertyName("surface")] string Surface,
    [property: JsonPropertyName("method")] string Method,
    [property: JsonPropertyName("outcome")] string Outcome,
    [property: JsonPropertyName("count")] long Count);

/// <summary>Bounded per-instance aggregates. The request marker is stored in HttpContext.Items for the current request only.</summary>
public sealed class AgentCounter
{
    private const long HourMs = 3_600_000;
    private readonly object marker = new(), sync = new();
    private readonly int hours;
    private readonly bool domainRoot;
    private readonly Action<AgentCount>? onCount;
    private readonly Dictionary<(long, string, string, string), AgentCount> totals = [];
    private readonly Dictionary<string, string> paths = new(StringComparer.Ordinal)
    {
        ["/.well-known/ucp"] = "ucp-profile",
        ["/ucp/mcp"] = "ucp-mcp",
        ["/ucp/catalog/search"] = "ucp-search",
        ["/ucp/catalog/lookup"] = "ucp-lookup",
        ["/ucp/catalog/product"] = "ucp-product",
    };

    /// <summary>Use a base path for mounted documents. Enable domainRoot to include original well-known requests and homepage GETs.</summary>
    public AgentCounter(string basePath = "", bool domainRoot = false, int hours = 24, Action<AgentCount>? onCount = null)
    {
        if (hours is < 1 or > 24) throw new ArgumentOutOfRangeException(nameof(hours));
        this.domainRoot = domainRoot;
        this.hours = hours;
        this.onCount = onCount;
        var prefix = basePath.Trim('/');
        if (prefix.Length > 0) prefix = "/" + prefix;
        foreach (var (key, path) in AgentGateway.DocumentPaths) paths[prefix + path] = key;
        paths[prefix + "/mcp"] = "mcp";
        paths[prefix + "/a2a"] = "a2a";
        if (domainRoot)
        {
            paths["/"] = "homepage";
            if (prefix.Length > 0)
                foreach (var key in new[] { "catalog", "mcp-connection-alias", "mcp-tool-card" })
                    paths[AgentGateway.DocumentPaths[key]] = "root-" + key;
        }
    }

    private long Prune()
    {
        var hour = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / HourMs * HourMs;
        foreach (var key in totals.Keys.Where(k => k.Item1 <= hour - hours * HourMs || k.Item1 > hour).ToArray())
            totals.Remove(key);
        return hour;
    }

    /// <summary>Record an explicit status once, including across rewrites. Never reads headers or query strings.</summary>
    public void Record(HttpRequest request, int status, HttpRequest? original = null, bool markdown = false)
    {
        var incoming = domainRoot && original != null ? original : request;
        var method = incoming.Method;
        if (method is not ("GET" or "HEAD" or "POST")) return;
        var surface = markdown ? "markdown" : paths.GetValueOrDefault(incoming.Path.Value ?? "") ??
                                             paths.GetValueOrDefault(request.Path.Value ?? "");
        if (surface == null || method == "POST" && surface is not ("mcp" or "a2a") &&
            (!surface.StartsWith("ucp-", StringComparison.Ordinal) || surface == "ucp-profile")) return;
        var outcome = status is >= 200 and < 400 ? "served" : "error";
        AgentCount delta;
        lock (sync)
        {
            if (request.HttpContext.Items.ContainsKey(marker) || original?.HttpContext.Items.ContainsKey(marker) == true) return;
            request.HttpContext.Items[marker] = true;
            if (original != null) original.HttpContext.Items[marker] = true;
            var hour = Prune();
            var key = (hour, surface, method, outcome);
            delta = new(hour, surface, method, outcome, 1);
            totals[key] = delta with { Count = 1 + (totals.GetValueOrDefault(key)?.Count ?? 0) };
        }
        try { onCount?.Invoke(delta); }
        catch (Exception) { /* Optional sinks cannot fail the application request. */ }
    }

    /// <summary>Copy the retained totals and remove expired hours.</summary>
    public IReadOnlyList<AgentCount> Snapshot()
    {
        lock (sync) { Prune(); return totals.Values.ToArray(); }
    }
}

/// <summary>Exact anonymous document names and allowed browser origins. An optional static renderer receives a clean GET.</summary>
public sealed record PublicDocumentOptions(string[] Documents, string[] Origins, IReadOnlyDictionary<string, string>? Signals = null,
    RequestDelegate? Render = null);

public sealed partial class AgentGateway
{
    /// <summary>Fixed document labels and unprefixed discovery paths.</summary>
    public static IReadOnlyDictionary<string, string> DocumentPaths { get; } =
        new System.Collections.ObjectModel.ReadOnlyDictionary<string, string>(new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["llms"] = "/llms.txt",
            ["agents-md"] = "/agents.md",
            ["agents"] = "/agents",
            ["catalog"] = "/.well-known/ai-catalog.json",
            ["a2a-card"] = "/.well-known/agent-card.json",
            ["a2a-alias"] = "/.well-known/agent.json",
            ["mcp-tool-card"] = "/.well-known/mcp-server-card.json",
            ["mcp-connection-card"] = "/mcp/server-card",
            ["mcp-connection-alias"] = "/.well-known/mcp/server-card.json",
            ["webmcp-script"] = "/webmcp.js",
        });

    /// <summary>Whether the path is a mounted GET/HEAD document. The tool card can still require credentials.</summary>
    public bool IsDocument(string path)
    {
        if (BuiltinDocument(path)) return true;
        if (!path.StartsWith(options.BasePath + "/", StringComparison.Ordinal)) return false;
        var fixedPath = FixedPath(path[options.BasePath.Length..]);
        return MatchRoute("GET", fixedPath).Document && MatchRoute("HEAD", fixedPath).Document;
    }

    private bool BuiltinDocument(string path) => path.StartsWith(options.BasePath + "/", StringComparison.Ordinal) &&
        path[options.BasePath.Length..].TrimEnd('/') switch
        {
            "/agents" => options.Guides!.Agents,
            "/agents.md" => options.Guides!.AgentsMarkdown,
            "/llms.txt" => Enabled("llmsTxt"),
            CatalogPath => Enabled("aiCatalog"),
            AgentCardPath or OldAgent => Enabled("a2a"),
            ConnectionPath or ConnectionAlias or ToolCardPath => Enabled("aiCatalog") && Enabled("mcp"),
            "/webmcp.js" => Enabled("mcp"),
            _ => false
        };

    /// <summary>Handle opted-in public documents before host origin middleware. On false, continue to the host's normal policy.</summary>
    public Func<HttpContext, Task<bool>> PublicDocumentHandler(PublicDocumentOptions config)
    {
        var paths = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (string key in config.Documents)
        {
            if (!DocumentPaths.TryGetValue(key, out var path) || key == "mcp-tool-card")
                throw new ArgumentException("Expected an anonymous public document.");
            if (IsDocument(Path(path))) paths[Path(path)] = key;
        }
        var allowedOrigins = config.Origins.ToHashSet(StringComparer.Ordinal);
        bool any = allowedOrigins.Contains("*");
        string signal = config.Signals == null ? "" : ContentSignals.ContentSignal(config.Signals);
        const string methods = "GET, HEAD, OPTIONS";
        static bool Deny(HttpContext c)
        {
            var h = c.Response.Headers;
            h.CacheControl = "no-store";
            h.Vary = MergeVary(h.Vary.ToString(), "Origin");
            h.Remove("Access-Control-Allow-Origin");
            h.Remove("Access-Control-Allow-Credentials");
            h.Remove("Access-Control-Allow-Private-Network");
            c.Response.StatusCode = 403;
            return true;
        }

        return async c =>
        {
            var r = c.Request;
            var path = RequestPath(r);
            if (r.Method is not ("GET" or "HEAD" or "OPTIONS") || !paths.TryGetValue(path, out var key)) return false;
            var from = r.Headers.Origin.ToString();
            if (r.Headers.Origin.Count > 1 || from.Length > 0 && !any && !allowedOrigins.Contains(from)) return Deny(c);
            string[] fields = key == "a2a-card" ? ["accept", "a2a-version"] : ["accept"];
            var clean = new DefaultHttpContext { RequestAborted = c.RequestAborted, RequestServices = c.RequestServices };
            using var body = new MemoryStream();
            clean.Response.Body = body;
            var h = clean.Response.Headers;
            if (r.Method == "OPTIONS")
            {
                if (r.Headers.AccessControlRequestMethod.ToString() is not ("" or "GET" or "HEAD") ||
                    r.Headers.AccessControlRequestHeaders.ToString().Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
                        .Any(k => !fields.Contains(k, StringComparer.OrdinalIgnoreCase))) return Deny(c);
                clean.Response.StatusCode = 204;
                h.Allow = h.AccessControlAllowMethods = methods;
                h.AccessControlAllowHeaders = string.Join(", ", fields);
                h.CacheControl = "no-store";
                h.Vary = "Access-Control-Request-Method, Access-Control-Request-Headers";
            }
            else
            {
                clean.Request.Method = "GET";
                clean.Request.Scheme = origin.Scheme;
                clean.Request.Host = new HostString(origin.Authority);
                clean.Request.Path = path;
                foreach (string k in fields)
                    if (r.Headers[k].ToString().Length > 0) clean.Request.Headers[k] = r.Headers[k];
                if (config.Render is null)
                {
                    clean.Connection.RemoteIpAddress = options.RateLimit is RateLimiter limiter
                        ? limiter.ClientAddress(c) : c.Connection.RemoteIpAddress;
                    await HandleAsync(clean);
                }
                else await config.Render(clean);
                await clean.Response.CompleteAsync();
                if (h.ContainsKey("Set-Cookie") || h.ContainsKey("WWW-Authenticate") || h.ContainsKey("Access-Control-Allow-Credentials")
                    || h.Vary.ToString().Split(',').Any(v => v.Trim().ToLowerInvariant() is "authorization" or "cookie" or "x-api-key"))
                    return Deny(c);
                if (key == "a2a-card") h.Vary = MergeVary(h.Vary.ToString(), "Accept", "A2A-Version");
            }
            if (signal.Length > 0 && !h.ContainsKey("Content-Signal")) h["Content-Signal"] = signal;
            h.Remove("Access-Control-Allow-Private-Network");
            h.Remove("Access-Control-Allow-Origin");
            foreach (var k in new[] { "Access-Control-Allow-Private-Network", "Access-Control-Allow-Credentials", "Access-Control-Allow-Origin" })
                c.Response.Headers.Remove(k);
            if (any || from.Length > 0) h.AccessControlAllowOrigin = any ? "*" : from;
            if (!any) h.Vary = MergeVary(h.Vary.ToString(), "Origin");
            h.AccessControlExposeHeaders = MergeVary(h.AccessControlExposeHeaders.ToString(), "Content-Signal", "Link", "X-Markdown-Tokens");
            c.Response.StatusCode = clean.Response.StatusCode;
            foreach (var pair in h)
            {
                if (pair.Key.Equals("Vary", StringComparison.OrdinalIgnoreCase))
                    c.Response.Headers.Vary = MergeVary(c.Response.Headers.Vary.ToString(), pair.Value.ToString());
                else c.Response.Headers[pair.Key] = pair.Value;
            }
            if (r.Method == "GET") await c.Response.Body.WriteAsync(body.GetBuffer().AsMemory(0, (int)body.Length), c.RequestAborted);
            return true;
        };
    }
}

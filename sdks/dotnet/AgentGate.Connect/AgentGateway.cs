using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace AgentGate.Connect;

/// <summary>Caller identity. Authorization uses the id and scopes, never a display name.</summary>
public sealed record Principal(string Id, string Name, IReadOnlyList<string> Scopes, bool Anonymous = false, string? Tenant = null)
{
    /// <summary>All listed scopes must be available. An explicit wildcard grants all scopes.</summary>
    public bool Has(params string[] scopes) => Scopes.Contains("*") || scopes.All(Scopes.Contains);
    internal static Principal Guest(string? session = null) => new(string.IsNullOrEmpty(session)
        ? "anon:req:" + Guid.NewGuid()
        : "anon:sess:" + AgentGateway.Digest(session)[..16], "anonymous", [], true);
}

/// <summary>Host-side scope decision for a registered tool. Approval and row access are separate checks.</summary>
public sealed record ToolCallDecision(bool Allowed, string? Reason = null, IReadOnlyList<string>? RequiredScopes = null);

/// <summary>Static key. An omitted scopes argument grants all scopes. An empty list grants none.</summary>
public sealed record GatewayKey(string Key, string? Name = null, string[]? Scopes = null)
{
    /// <inheritdoc/>
    public override string ToString() => Name ?? "GatewayKey";
}

/// <summary>Public documentation generated from the anonymous registry view.</summary>
public sealed record GuideOptions(bool Agents = false, bool AgentsMarkdown = false, bool LlmsTxt = false,
    bool Tokens = false, IReadOnlyDictionary<string, string>? Facts = null,
    Func<string, long>? CountTokens = null);

/// <summary>Set credentials to omit for calls without cookies. Structured results require structuredContent.</summary>
public sealed record BrowserTransport(string Credentials = "same-origin", string Result = "raw");

/// <summary>Call information, cancellation and progress. The handler must observe the cancellation token.</summary>
public sealed record CallContext(AgentGateway Gateway, HttpContext Http, Principal Principal, JsonNode? RequestId,
    CancellationToken Cancellation, string? Tool = null, JsonObject? Meta = null, JsonObject? ClientCapabilities = null,
    JsonArray? AcceptedOutputModes = null)
{
    internal Func<double, double?, string?, Task>? Progress { get; init; }
    internal Func<bool>? TimeoutElapsed { get; init; }
    /// <summary>Write a progress event if negotiated for this call.</summary>
    public Task ProgressAsync(double value, double? total = null, string? message = null) =>
        Progress?.Invoke(value, total, message) ?? Task.CompletedTask;
}

/// <summary>Return JSON data or a full MCP result. A2A and resources return their respective envelopes.</summary>
public delegate ValueTask<JsonObject> GatewayHandler(JsonObject arguments, CallContext call);

/// <summary>An application-specific HTTP route receives an optional authenticated identity.</summary>
public delegate Task GatewayRoute(HttpContext context, Principal caller);

/// <summary>Replace JSON input validation and return the object sent to approval, hooks and execution.</summary>
public delegate ValueTask<JsonObject> InputParser(JsonObject arguments, CancellationToken cancellation);

/// <summary>An intentional, caller-visible validation error. Keep secrets out of this message.</summary>
public sealed class InputIssue(string message) : Exception(message);

/// <summary>A single explicitly scoped or public tool.</summary>
public sealed record GatewayTool(string Name, string Description, JsonObject InputSchema, GatewayHandler Handler,
    bool Public = false, string[]? Scopes = null, string? Title = null, JsonObject? OutputSchema = null,
    JsonObject? Annotations = null, int? TimeoutMs = null, bool RequiresApproval = false, InputParser? ParseInput = null);

/// <summary>Configure independent gateway routes and application integration hooks before registration.</summary>
public sealed record GatewayOptions(string Name, string Url, string Description = "", string BasePath = "",
    string? ServerName = null, string Version = AgentGateway.SdkVersion, string? Instructions = null,
    string[]? ProtocolVersions = null, string? ServerCardUrl = null, string[]? Disabled = null,
    GatewayKey[]? Keys = null, bool Required = false, bool AllowImplicitPolicy = false,
    Func<string, HttpContext, ValueTask<Principal?>>? Verify = null,
    Func<HttpContext, ValueTask<Principal?>>[]? Authenticators = null,
    string[]? Origins = null, string[]? AllowedHosts = null,
    GuideOptions? Guides = null, BrowserTransport? WebMcp = null, JsonArray? CatalogEntries = null,
    string CatalogVersion = "0.9", AgentOptions? A2A = null, bool ExposeErrors = false,
    int MaxBodyBytes = 1 << 20, Action<JsonObject>? OnEvent = null,
    Func<JsonObject, JsonNode?, bool, string?>? Validator = null,
    Func<JsonObject, CallContext, ValueTask<JsonObject?>>? BeforeToolCall = null,
    Func<JsonObject, CallContext, JsonObject, ValueTask<JsonObject?>>? AfterToolCall = null,
    IQuota? RateLimit = null, IApprovalService? Approvals = null, IAuthorizationServer? OAuth = null,
    string[]? Audience = null, string[]? AuthorizationServers = null, bool AllowPrivateNetwork = false,
    int MaxSessions = 1000, int MaxSessionsPerPrincipal = 100)
{
    /// <summary>Optional per-operation MCP counters, independent of the audit hook.</summary>
    public McpAnalytics? McpAnalytics { get; init; }
}

/// <summary>Quota hooks can add response headers. A false result returns 429.</summary>
public interface IQuota
{
    /// <summary>Check anonymous traffic, failed credentials or a verified principal.</summary>
    ValueTask<bool> CheckAsync(HttpContext context, Principal? principal, bool authenticatedRoute);
}

/// <summary>Authorization server integration. Token verification must fail closed.</summary>
public interface IAuthorizationServer
{
    /// <summary>Register protocol endpoints before serving.</summary>
    void Mount(AgentGateway gateway);
    /// <summary>Resolve a bearer token into a principal or null.</summary>
    ValueTask<Principal?> VerifyAsync(string token, CancellationToken cancellation);
}

/// <summary>Human approval service integration.</summary>
public interface IApprovalService
{
    /// <summary>Register authenticated approval routes.</summary>
    void Mount(AgentGateway gateway);
    /// <summary>Return null only if execution is authorized. Other results short-circuit execution.</summary>
    ValueTask<JsonObject?> AuthorizeAsync(CallContext context, JsonObject descriptor, JsonObject arguments,
        JsonObject parameters, bool modern);
}

/// <summary>In-process ASP.NET Core gateway. HTTP routes are sealed on the first request.</summary>
public sealed partial class AgentGateway
{
    internal const string SdkVersion = "1.4.0";
    internal const string Current = "2026-07-28";
    /// <summary>Built-in MCP revisions, newest first.</summary>
    public static IReadOnlyList<string> ProtocolVersions => [Current, "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
    private readonly GatewayOptions options;
    internal IReadOnlyList<(byte[] Hash, Principal Identity)> StaticKeys => keys;
    internal bool HasIdentity => hasIdentity;
    internal string DefaultOAuthIssuer { get; }
    internal bool AllowsSandbox => Payments.SandboxAccess.OptIn || origin.IsLoopback && !Payments.SandboxAccess.ExplicitProduction;
    internal string[] Audience => [.. options.Audience ?? []];
    private bool HasIssuer => options.OAuth != null || options.AuthorizationServers?.Length > 0;
    private readonly Uri origin;
    private readonly HashSet<string> origins = new(StringComparer.Ordinal);
    private readonly HashSet<string> hosts = new(StringComparer.OrdinalIgnoreCase);
    private readonly List<(byte[] Hash, Principal Identity)> keys = [];
    private readonly string[] versions;
    private readonly JsonObject info;
    private readonly bool hasIdentity;
    private readonly Dictionary<(string, string), (GatewayRoute Handler, bool Protected, bool Document)> routes = [];
    private readonly object registration = new();
    private bool started;

    private sealed record Entry(JsonObject Info, GatewayHandler Handler, string[] Scopes,
        Func<JsonNode?, JsonNode?>? Project = null, int Timeout = 30_000, InputParser? ParseInput = null,
        JsonObject? OriginalInput = null);
    private readonly Dictionary<string, Registry<Entry>> entries = new()
    {
        ["tools"] = new(e => Str(e.Info["name"]) ?? ""),
        ["resources"] = new(e => Str(e.Info["uri"]) ?? ""),
        ["prompts"] = new(e => Str(e.Info["name"]) ?? "")
    };

    internal static string Digest(string s) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(s)));
    internal static string? Str(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
    internal static bool Bool(JsonNode? n) => n is JsonValue v && v.TryGetValue<bool>(out var b) && b;
    internal static JsonObject Copy(JsonObject data) => data.DeepClone().AsObject();
    internal static JsonArray Strings(IEnumerable<string> values) => new(values.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray());
    private static Uri? Origin(string? text)
    {
        if (!Uri.TryCreate(text, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https") ||
            u.UserInfo != "" || u.AbsolutePath != "/" || u.Query != "" || u.Fragment != "" ||
            text.Any(char.IsWhiteSpace) || text.IndexOfAny(['\\', '%', '@']) >= 0) return null;
        try { return AsciiHost(u); }
        catch (UriFormatException) { return null; }
    }

    // HTTP Host and Origin headers use the ASCII form, including when a
    // framework has decoded a punycode Host header for display.
    private static Uri AsciiHost(Uri address) => address.HostNameType == UriHostNameType.Dns
        ? new UriBuilder(address) { Host = address.IdnHost }.Uri
        : address;

    internal bool SameOrigin(string value) => Origin(value) == origin;

    private static string[] Scopes(string[]? scopes)
    {
        if (scopes == null) return [];
        if (scopes.Any(string.IsNullOrWhiteSpace) || scopes.Length != scopes.Distinct().Count())
            throw new ArgumentException("Invalid or duplicate scopes.");
        return [.. scopes];
    }

    /// <summary>Configure a gateway. Malformed policies fail construction or registration.</summary>
    public AgentGateway(GatewayOptions configuration)
    {
        origin = Origin(configuration.Url) ?? throw new ArgumentException("Expected an HTTP(S) origin.");
        DefaultOAuthIssuer = configuration.Url.TrimEnd('/') + configuration.BasePath.TrimEnd('/');
        if (string.IsNullOrWhiteSpace(configuration.Name) || configuration.MaxBodyBytes < 1 ||
            configuration.MaxSessions < 1 || configuration.MaxSessionsPerPrincipal < 1 ||
            !Regex.IsMatch(configuration.BasePath, @"\A(?:/[a-zA-Z0-9._~-]+)*/?\z", RegexOptions.NonBacktracking) ||
            configuration.BasePath.Split('/').Any(v => v is "." or ".."))
            throw new ArgumentException("Invalid site, request limit or base path.");
        if (configuration.WebMcp is { } web && (web.Credentials is not ("omit" or "same-origin") ||
            web.Result is not ("raw" or "structured"))) throw new ArgumentException("Invalid WebMCP transport.");
        foreach (var key in configuration.Keys ?? [])
        {
            if (string.IsNullOrWhiteSpace(key.Key)) throw new ArgumentException("Empty API key.");
            var digest = SHA256.HashData(Encoding.UTF8.GetBytes(key.Key));
            var shortId = Convert.ToHexStringLower(digest)[..8];
            if (keys.Any(k => k.Identity.Id == "key:" + shortId)) throw new ArgumentException("Duplicate API key id.");
            keys.Add((digest, new Principal("key:" + shortId, key.Name ?? "key-" + shortId,
                Array.AsReadOnly(Scopes(key.Scopes ?? ["*"])))));
        }
        var agent = configuration.A2A ?? new AgentOptions();
        options = configuration with
        {
            Url = origin.GetLeftPart(UriPartial.Authority),
            BasePath = configuration.BasePath.TrimEnd('/'),
            Audience = [.. configuration.Audience ?? []],
            AuthorizationServers = [.. configuration.AuthorizationServers ?? []],
            Keys = null,
            Disabled = [.. configuration.Disabled ?? []],
            Origins = [.. configuration.Origins ?? []],
            AllowedHosts = [.. configuration.AllowedHosts ?? []],
            Authenticators = [.. configuration.Authenticators ?? []],
            Guides = configuration.Guides ?? new(),
            A2A = agent with { Scopes = Scopes(agent.Scopes) },
        };
        serverCardUrl = string.IsNullOrEmpty(options.ServerCardUrl) ? Absolute(ConnectionPath) : ResolvePublic(options.ServerCardUrl);
        hasIdentity = keys.Count > 0 || configuration.Verify != null || configuration.OAuth != null ||
            configuration.Authenticators?.Length > 0;
        if (!hasIdentity && (configuration.Required || agent.Scopes?.Length > 0))
            throw new ArgumentException("An identity source is required.");
        foreach (var url in options.Origins ?? [])
        {
            if (url != "*" && Origin(url)?.GetLeftPart(UriPartial.Authority) != url)
                throw new ArgumentException("Invalid allowed origin.");
            origins.Add(url);
        }
        hosts.Add(origin.Authority);
        foreach (var authority in options.AllowedHosts ?? [])
        {
            if (authority.IndexOfAny(['/', '?', '#']) >= 0) throw new ArgumentException("Invalid allowed host.");
            hosts.Add(Origin(origin.Scheme + "://" + authority)?.Authority ?? throw new ArgumentException("Invalid allowed host."));
        }
        versions = [.. configuration.ProtocolVersions ?? [], .. ProtocolVersions];
        info = new() { ["name"] = options.ServerName ?? "agentgate", ["version"] = options.Version };
        if (options.OAuth != null) options.OAuth.Mount(this);
        else if (HasIssuer)
            Route("GET", OAuthServer.ProtectedPath, (ctx, _) => JsonAsync(ctx, new JsonObject
            {
                ["resource"] = options.Audience.FirstOrDefault() ?? options.Url,
                ["authorization_servers"] = JsonSerializer.SerializeToNode(options.AuthorizationServers),
                ["bearer_methods_supported"] = new JsonArray("header")
            }));
        options.Approvals?.Mount(this);
        foreach (var skill in agent.Skills ?? []) skills.Register(Copy(skill!.AsObject()), "config");
    }

    /// <summary>Prefix a gateway-local path.</summary>
    public string Path(string path) => options.BasePath + "/" + path.TrimStart('/');
    /// <summary>Absolute address based on the configured site origin.</summary>
    public string Absolute(string path) => options.Url + Path(path);
    private bool Enabled(string surface) => !options.Disabled!.Contains(surface);
    private string Instructions() => string.Join("\n", new[] { options.Instructions?.Trim() is { Length: > 0 } value
        ? value : $"Agent endpoint for {options.Name}." }.Concat(entries["tools"].List().Where(item =>
            item.Project != null && item.Scopes.Length == 0).Select(item =>
            $"For {item.Info["name"]}, use responseMode: \"compact\" for a smaller result or omit it for full details.")));

    /// <summary>Run trusted in-process code. Register custom HTTP routes before serving.</summary>
    public AgentGateway Use(Action<AgentGateway> plugin)
    {
        plugin(this);
        return this;
    }

    /// <summary>Register a route relative to the configured base path. Authenticated routes use standard identity resolution.</summary>
    public AgentGateway Route(string method, string path, GatewayRoute handler, bool authenticated = false) =>
        Mount([method.ToUpperInvariant()], path, handler, authenticated, false);

    /// <summary>Register a GET and HEAD renderer under one access policy, relative to BasePath.</summary>
    public AgentGateway Document(string path, GatewayRoute handler, bool authenticated = false) =>
        Mount(["GET", "HEAD"], path, handler, authenticated, true);

    private static string FixedPath(string path) => path.TrimEnd('/') is { Length: > 0 } value ? value : "/";
    private AgentGateway Mount(string[] methods, string path, GatewayRoute handler, bool authenticated, bool document)
    {
        ArgumentNullException.ThrowIfNull(handler);
        var fixedPath = FixedPath(path);
        lock (registration)
        {
            if (started || !path.StartsWith('/') || Reserved.Contains(fixedPath) ||
                methods.Any(method => routes.ContainsKey((method, fixedPath))))
                throw new ArgumentException("Late, invalid or duplicate route.");
            foreach (var method in methods) routes.Add((method, fixedPath), (handler, authenticated, document));
            return this;
        }
    }

    private (GatewayRoute? Handler, bool Protected, bool Document) MatchRoute(string? method, string path)
    {
        lock (registration)
        {
            foreach (var ((verb, pattern), entry) in routes)
                if ((method == null || verb == method || verb == "ANY") && (pattern == path ||
                    pattern.EndsWith("/*", StringComparison.Ordinal) && path.StartsWith(pattern[..^1], StringComparison.Ordinal)))
                    return entry;
        }
        return default;
    }

    /// <summary>Use the full request path, including BasePath. Query strings do not affect routing.</summary>
    public bool MatchesPath(string pathname)
    {
        if (!Uri.TryCreate(origin, pathname, out var url)) return false;
        return MatchesGatewayPath(FixedPath(url.AbsolutePath));
    }

    // PathBase is where IIS and UsePathBase put the consumed prefix.
    // Keep request objects unchanged so ASP.NET handlers can inspect both.
    internal static string RequestPath(HttpRequest request) =>
        (request.PathBase + request.Path).Value ?? "/";

    private bool MatchesGatewayPath(string raw)
    {
        if (options.BasePath.Length > 0 && (HasIssuer && raw == OAuthServer.ProtectedPath + options.BasePath ||
            options.OAuth != null && raw == OAuthServer.MetadataPath + options.BasePath)) return true;
        if (!raw.StartsWith(options.BasePath + "/", StringComparison.Ordinal)) return false;
        var path = raw[options.BasePath.Length..];
        return BuiltinDocument(raw) || path == "/health" || path == "/mcp" && Enabled("mcp") ||
            path == "/a2a" && Enabled("a2a") ||
            MatchRoute(null, path).Handler != null;
    }

    private AgentGateway Register(string kind, string owner, Entry value)
    {
        if (value.Handler == null || !hasIdentity && value.Scopes.Length != 0)
            throw new ArgumentException("Invalid declaration or missing identity source.");
        entries[kind].Register(value with { Info = Copy(value.Info) }, owner);
        return this;
    }

    /// <summary>Expose a tool after verifying its policy, schema and optional projection.</summary>
    public AgentGateway Tool(GatewayTool tool) => AddTool(tool, "gateway");
    private AgentGateway AddTool(GatewayTool tool, string owner)
    {
        var scopes = Scopes(tool.Scopes);
        if (!Regex.IsMatch(tool.Name, @"\A[a-zA-Z0-9_.-]{1,128}\z") ||
            tool.Public && scopes.Length > 0 || !tool.Public && scopes.Length == 0 && !options.AllowImplicitPolicy ||
            tool.RequiresApproval && options.Approvals == null || tool.TimeoutMs <= 0)
            throw new ArgumentException("Invalid tool policy, name, approval or timeout.");
        var descriptor = new JsonObject
        {
            ["name"] = tool.Name,
            ["description"] = tool.Description,
            ["inputSchema"] = Copy(tool.InputSchema)
        };
        if (tool.Public) descriptor["public"] = true;
        if (scopes.Length != 0) descriptor["scopes"] = Strings(scopes);
        if (tool.Title != null) descriptor["title"] = tool.Title;
        if (tool.OutputSchema != null)
        {
            if (Str(tool.OutputSchema["type"]) != "object") throw new ArgumentException("Tool output schema needs an object root.");
            descriptor["outputSchema"] = Copy(tool.OutputSchema);
        }
        if (tool.Annotations != null) descriptor["annotations"] = Copy(tool.Annotations);
        if (tool.RequiresApproval) descriptor["requiresApproval"] = true;
        if (tool.TimeoutMs != null) descriptor["timeoutMs"] = tool.TimeoutMs.Value;
        var project = GatewaySchema.Compact(descriptor);
        return Register("tools", owner, new Entry(descriptor, tool.Handler, scopes, project, tool.TimeoutMs ?? 30_000,
            tool.ParseInput, Copy(tool.InputSchema)));
    }

    /// <summary>Register an MCP resource. Use scopes for private data.</summary>
    public AgentGateway Resource(string uri, string name, GatewayHandler read, string? mimeType = null,
        string[]? scopes = null, string? description = null) => AddResource(uri, name, read, mimeType, scopes, description, "gateway");
    private AgentGateway AddResource(string uri, string name, GatewayHandler read, string? mimeType, string[]? scopes, string? description, string owner)
    {
        var item = new JsonObject { ["uri"] = uri, ["name"] = name };
        if (mimeType != null) item["mimeType"] = mimeType;
        if (description != null) item["description"] = description;
        return Register("resources", owner, new(item, read, Scopes(scopes)));
    }

    /// <summary>Register an MCP prompt and optional argument descriptions.</summary>
    public AgentGateway Prompt(string name, GatewayHandler get, string? description = null,
        JsonArray? arguments = null, string[]? scopes = null) => AddPrompt(name, get, description, arguments, scopes, "gateway");
    private AgentGateway AddPrompt(string name, GatewayHandler get, string? description, JsonArray? arguments, string[]? scopes, string owner)
    {
        var item = new JsonObject { ["name"] = name };
        if (description != null) item["description"] = description;
        if (arguments != null) item["arguments"] = arguments.DeepClone();
        return Register("prompts", owner, new(item, get, Scopes(scopes)));
    }

    /// <summary>A caller-specific snapshot. Changes to returned objects cannot mutate policy.</summary>
    public JsonArray Visible(string kind, Principal? caller = null)
    {
        var p = caller ?? Principal.Guest();
        var array = new JsonArray();
        foreach (var value in entries[kind].List()) if (p.Has(value.Scopes)) array.Add(Copy(value.Info));
        return array;
    }

    private JsonObject Capabilities()
    {
        var caps = new JsonObject();
        foreach (var (kind, values) in entries)
            if (values.Count != 0)
            {
                var cap = new JsonObject { ["listChanged"] = false };
                if (kind == "resources") cap["subscribe"] = false;
                caps[kind] = cap;
            }
        return caps;
    }

    internal void Emit(JsonObject data)
    {
        if (options.OnEvent == null) return;
        try
        {
            data["ts"] = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
            options.OnEvent(data);
        }
        catch (Exception ex) { Trace.TraceError("AgentGate audit hook failed: {0}", ex.GetType().Name); }
    }

    /// <summary>Returns null for an unknown tool. Scope details are for trusted host code.</summary>
    public ToolCallDecision? DecideToolCall(Principal caller, string name)
    {
        var entry = entries["tools"].Get(name);
        if (entry == null) return null;
        return caller.Has(entry.Scopes) ? new(true) : new(false, "missing_scopes", Array.AsReadOnly(entry.Scopes));
    }

    /// <summary>Check a registered resource URI or prompt name against this identity.</summary>
    public bool CanRead(Principal caller, string kind, string key) =>
        kind is "resources" or "prompts" && entries[kind].Get(key) is { } entry && caller.Has(entry.Scopes);

    internal static string Credential(HttpContext context)
    {
        var headers = context.Request.Headers;
        var auth = headers.Authorization.ToString().Trim();
        return auth.Length > 7 && auth[6] is (' ' or '\t') && auth.StartsWith("Bearer", StringComparison.OrdinalIgnoreCase)
            ? auth[7..].Trim() : headers["X-Api-Key"].ToString().Trim();
    }

    /// <summary>Authenticate on a host route. A null result sends 401 or 503 on identity provider outages.
    /// The host owns route quotas.</summary>
    public async ValueTask<Principal?> RequireAuthAsync(HttpContext context)
    {
        try
        {
            var caller = await IdentifyAsync(context);
            if (caller == null) await UnauthorizedAsync(context);
            return caller;
        }
        catch (IdentityProviderUnavailableException ex)
        {
            await UnavailableAsync(context, ex);
            return null;
        }
    }

    private static async Task UnavailableAsync(HttpContext context, IdentityProviderUnavailableException ex)
    {
        LogFailure(Logger(context), "identity provider", ex);
        if (context.Response.HasStarted) { context.Abort(); return; }
        context.Response.Headers.Remove("WWW-Authenticate");
        context.Response.Headers.CacheControl = "no-store";
        context.Response.Headers.RetryAfter = "1";
        await JsonAsync(context, new JsonObject { ["error"] = "temporarily_unavailable" }, 503);
    }

    private async Task UnauthorizedAsync(HttpContext context)
    {
        context.Response.Headers.WWWAuthenticate = "Bearer realm=\"agentgate\"" + (HasIssuer
            ? $", resource_metadata=\"{Absolute("/.well-known/oauth-protected-resource")}\"" : "");
        await JsonAsync(context, new JsonObject
        {
            ["error"] = "unauthorized",
            ["message"] = "Send a bearer token in Authorization or an API key in X-Api-Key."
        }, 401);
    }

    private async ValueTask<Principal?> IdentifyAsync(HttpContext context)
    {
        var headers = context.Request.Headers;
        var token = Credential(context);
        if (token.Length == 0) return options.Required ? null : Principal.Guest(headers["Mcp-Session-Id"]);
        var sum = SHA256.HashData(Encoding.UTF8.GetBytes(token));
        foreach (var pair in keys)
            if (CryptographicOperations.FixedTimeEquals(pair.Hash, sum)) return pair.Identity;
        if (options.OAuth != null && await options.OAuth.VerifyAsync(token, context.RequestAborted) is { } oauth) return oauth;
        if (options.Verify != null && await options.Verify(token, context) is { } checkedCaller) return checkedCaller;
        IdentityProviderUnavailableException? unavailable = null;
        foreach (var verify in options.Authenticators!)
        {
            try { if (await verify(context) is { } principal) return principal; }
            catch (IdentityProviderUnavailableException ex) { unavailable = ex; }
        }
        if (unavailable != null) throw unavailable;
        return null;
    }

    private sealed class GatewayPaths(AgentGateway gateway) : IRouteConstraint
    {
        public bool Match(HttpContext? context, IRouter? route, string routeKey,
            RouteValueDictionary values, RouteDirection direction) =>
            direction == RouteDirection.IncomingRequest && context != null &&
            gateway.MatchesGatewayPath(FixedPath(RequestPath(context.Request)));
    }

    /// <summary>Mount only registered paths. Unrelated requests remain available
    /// to static files, conventional MVC and host fallback endpoints.</summary>
    public void Map(IEndpointRouteBuilder endpoints)
    {
        var pattern = Microsoft.AspNetCore.Routing.Patterns.RoutePatternFactory.Parse(
            "/{**agentgatePath}", defaults: null, parameterPolicies: new { agentgatePath = new GatewayPaths(this) });
        Microsoft.AspNetCore.Builder.EndpointRouteBuilderExtensions.Map(endpoints, pattern, (RequestDelegate)HandleAsync);
    }

    /// <summary>An ASP.NET request delegate for app.Run or an explicit endpoint.</summary>
    public async Task HandleAsync(HttpContext context)
    {
        lock (registration) started = true;
        using var simulation = Payments.SandboxAccess.Enter(origin.IsLoopback);
        var start = Stopwatch.GetTimestamp();
        var head = HttpMethods.IsHead(context.Request.Method);
        var body = head ? context.Response.Body : null;
        if (head) context.Response.Body = Stream.Null;
        try
        {
            await DispatchAsync(context);
            context.RequestAborted.ThrowIfCancellationRequested();
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
        {
            if (!context.Response.HasStarted) throw;
            context.Abort();
        }
        catch (IdentityProviderUnavailableException ex) { await UnavailableAsync(context, ex); }
        catch (Exception ex)
        {
            LogFailure(Logger(context), "request", ex);
            if (context.Response.HasStarted) context.Abort();
            else
            {
                context.Response.Clear();
                context.Response.Headers.CacheControl = "no-store";
                await JsonAsync(context, new JsonObject { ["error"] = options.ExposeErrors ? ex.Message : "internal_error" }, 500);
            }
        }
        finally
        {
            if (body != null) context.Response.Body = body;
            if (context.Request.Method != "OPTIONS" || context.Response.StatusCode != 204)
                Emit(new JsonObject
                {
                    ["type"] = "request",
                    ["path"] = FixedPath(RequestPath(context.Request)),
                    ["method"] = context.Request.Method,
                    ["status"] = context.Response.StatusCode,
                    ["durationMs"] = (int)Stopwatch.GetElapsedTime(start).TotalMilliseconds
                });
        }
    }

    internal static async Task JsonAsync(HttpContext c, JsonNode data, int status = 200, string type = "application/json")
    {
        c.Response.StatusCode = status;
        c.Response.ContentType = type + "; charset=utf-8";
        if (HttpMethods.IsHead(c.Request.Method)) return;
        var json = type == "application/json" || type.EndsWith("+json", StringComparison.OrdinalIgnoreCase);
        await c.Response.WriteAsync(json ? TextJson(data) : data.ToJsonString(), c.RequestAborted);
    }

    // Count the envelope before dispatch. Invalid JSON and unsupported
    // oversized batches still cost one request but cannot invoke a handler.
    private static int BatchCost(Stream input)
    {
        if (input is not MemoryStream body || !body.TryGetBuffer(out var bytes)) return 1;
        try
        {
            var data = bytes.AsSpan();
            if (data.StartsWith(Encoding.UTF8.Preamble)) data = data[Encoding.UTF8.Preamble.Length..];
            var reader = new Utf8JsonReader(data);
            if (!reader.Read() || reader.TokenType != JsonTokenType.StartArray) return 1;
            int count = 0;
            while (reader.Read() && reader.TokenType != JsonTokenType.EndArray)
            {
                if (++count > 256) return 1;
                reader.Skip();
            }
            return Math.Max(count, 1);
        }
        catch (JsonException) { return 1; }
    }

    private async Task DispatchAsync(HttpContext c)
    {
        var r = c.Request;
        var path = FixedPath(RequestPath(r));
        var h = c.Response.Headers;
        if (options.BasePath.Length > 0 && HasIssuer)
        {
            if (path == OAuthServer.ProtectedPath + options.BasePath) path = Path(OAuthServer.ProtectedPath);
            else if (options.OAuth != null && path == OAuthServer.MetadataPath + options.BasePath)
                path = Path(OAuthServer.MetadataPath);
        }
        if (!path.StartsWith(options.BasePath + "/", StringComparison.Ordinal))
        {
            await JsonAsync(c, new JsonObject { ["error"] = "not_found" }, 404);
            return;
        }
        path = path[options.BasePath.Length..];
        if (new[] { "Host", "Authorization", "X-Api-Key", "Mcp-Session-Id", "Origin" }.Any(k => r.Headers[k].Count > 1))
        {
            c.Response.StatusCode = 400;
            return;
        }
        var from = r.Headers.Origin.ToString();
        var allowed = !r.Headers.ContainsKey("Origin") || from == options.Url || from != "*" && origins.Contains(from);
        if (path == "/mcp" && Enabled("mcp") && (!allowed || !r.Host.HasValue || r.Host.Value!.IndexOfAny(['/', '?', '#']) >= 0 ||
            Origin(origin.Scheme + "://" + r.Host.Value) is not { } address || !hosts.Contains(address.Authority)))
        {
            h.CacheControl = "no-store";
            h.Vary = MergeVary(h.Vary.ToString(), "Origin");
            c.Response.StatusCode = 403;
            return;
        }
        h.Vary = MergeVary(h.Vary.ToString(), "Origin");
        h.AccessControlExposeHeaders = "link, mcp-session-id, mcp-protocol-version, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset, www-authenticate, payment-receipt";
        if (origins.Contains("*")) h.AccessControlAllowOrigin = "*";
        else if (origins.Contains(from)) h.AccessControlAllowOrigin = from;
        if (Enabled("aiCatalog") && h.Link.Count == 0)
            h.Link = $"<{Absolute(CatalogPath)}>; rel=\"ai-catalog\"; type=\"{CatalogType}\"";
        if (r.Method == "OPTIONS")
        {
            var methods = "GET, POST, DELETE, OPTIONS";
            var fields = "content-type, authorization, payment-authorization, x-api-key, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id";
            if (Enabled("a2a") && path is "/a2a" or AgentCardPath or OldAgent)
            {
                methods = path == "/a2a" ? "POST, OPTIONS" : "GET, HEAD, OPTIONS";
                fields = "accept, content-type, authorization, x-api-key" + (path == OldAgent ? "" : ", a2a-version");
            }
            h.Allow = h.AccessControlAllowMethods = methods;
            h.AccessControlAllowHeaders = fields;
            h.AccessControlMaxAge = "86400";
            h.Vary = MergeVary(h.Vary.ToString(), "Origin, Access-Control-Request-Method, Access-Control-Request-Private-Network");
            if (options.AllowPrivateNetwork && from != "*" && origins.Contains(from) &&
                !string.IsNullOrEmpty(r.Headers.AccessControlRequestMethod) &&
                r.Headers["Access-Control-Request-Private-Network"].ToString() == "true")
            {
                h.AccessControlAllowOrigin = from;
                h["Access-Control-Allow-Private-Network"] = "true";
            }
            c.Response.StatusCode = 204;
            return;
        }
        if (r.Method is not ("GET" or "HEAD"))
        {
            Task TooLarge() => JsonAsync(c, new JsonObject
            {
                ["error"] = "payload_too_large",
                ["message"] = FormattableString.Invariant($"Request body exceeds {options.MaxBodyBytes} bytes")
            }, 413);
            if (r.ContentLength > options.MaxBodyBytes) { await TooLarge(); return; }
            var body = new MemoryStream();
            c.Response.RegisterForDispose(body);
            var buffer = new byte[16384];
            int read;
            try
            {
                while ((read = await r.Body.ReadAsync(buffer, c.RequestAborted)) > 0)
                {
                    if (read + body.Length > options.MaxBodyBytes) { await TooLarge(); return; }
                    body.Write(buffer, 0, read);
                }
            }
            catch (IOException) when (!c.RequestAborted.IsCancellationRequested)
            {
                await JsonAsync(c, new JsonObject { ["error"] = "invalid_body" }, 400);
                return;
            }
            if (r.ContentLength is long declared && body.Length != declared)
            {
                await JsonAsync(c, new JsonObject { ["error"] = "invalid_body" }, 400);
                return;
            }
            body.Position = 0;
            r.Body = body;
        }
        var route = Reserved.Contains(path) || r.Method is "GET" or "HEAD" && BuiltinDocument(options.BasePath + path)
            ? default : MatchRoute(r.Method, path);
        var gated = path == "/mcp" && Enabled("mcp") && r.Method is "GET" or "POST" or "DELETE" ||
            path == ToolCardPath && BuiltinDocument(options.BasePath + path) && r.Method is "GET" or "HEAD" ||
            path == "/a2a" && Enabled("a2a") && r.Method == "POST" || route.Protected;
        if (path == "/health" && r.Method == "GET")
        {
            await JsonAsync(c, new JsonObject { ["ok"] = true, ["name"] = options.Name });
            return;
        }
        var units = options.RateLimit != null && gated && path == "/mcp" && r.Method == "POST"
            ? BatchCost(r.Body) : 1;
        Principal? caller;
        if (options.RateLimit is RateLimiter limiter)
        {
            var token = Credential(c);
            var hash = SHA256.HashData(Encoding.UTF8.GetBytes(token));
            var known = token.Length > 0 && keys.Any(k => CryptographicOperations.FixedTimeEquals(k.Hash, hash));
            RateDecision decision;
            (caller, decision) = await limiter.Admit(c, gated, known, IdentifyAsync, units);
            if (!decision.Apply(c))
            {
                await JsonAsync(c, new JsonObject
                {
                    ["error"] = "rate_limited",
                    ["message"] = "Too many requests",
                    ["retryAfterMs"] = decision.RetryAfterMs
                }, 429);
                return;
            }
        }
        else
        {
            caller = gated ? await IdentifyAsync(c) : null;
            if (options.RateLimit != null)
            {
                for (int i = 0; i < units; i++)
                {
                    if (await options.RateLimit.CheckAsync(c, caller, gated)) continue;
                    await JsonAsync(c, new JsonObject { ["error"] = "rate_limited" }, 429);
                    return;
                }
            }
        }
        if (path == ToolCardPath && r.Method is "GET" or "HEAD" && caller == null)
        {
            h.CacheControl = "private, no-store";
            h.Append("Vary", "authorization, x-api-key");
            if (string.IsNullOrEmpty(r.Headers.Authorization) && string.IsNullOrEmpty(r.Headers["X-Api-Key"]))
                caller = Principal.Guest();
        }
        if (gated && caller == null)
        {
            await UnauthorizedAsync(c);
            return;
        }
        caller ??= Principal.Guest();
        if (route.Handler != null)
        {
            var vary = h.Vary.ToString();
            void RestoreVary() => h.Vary = MergeVary(vary, h.Vary.ToString());
            c.Response.OnStarting(() => { RestoreVary(); return Task.CompletedTask; });
            await route.Handler(c, caller);
            if (!c.Response.HasStarted) RestoreVary();
        }
        else if (path == "/mcp" && Enabled("mcp") && r.Method is "POST" or "GET" or "DELETE")
            await McpAsync(c, caller);
        else if (path == "/a2a" && Enabled("a2a") && r.Method == "POST")
            await A2AAsync(c, caller);
        else if (r.Method is not ("GET" or "HEAD") || !await DocumentAsync(c, path, caller))
            await JsonAsync(c, new JsonObject { ["error"] = "not_found" }, 404);
    }
}

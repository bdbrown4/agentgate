using System.Net;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>A fixed operator-owned endpoint. A custom sender is trusted in-process code.</summary>
public abstract record FederationSource(string Namespace, string Url, bool AllowLoopback = false, int? TimeoutMs = null)
{
    /// <summary>Service credentials, evaluated for each exchange after checking the switch.</summary>
    [JsonIgnore]
    public Func<CancellationToken, ValueTask<IReadOnlyDictionary<string, string>>>? Headers { get; init; }
    /// <summary>Custom HTTP binding. Incompatible with an allowed origins list.</summary>
    [JsonIgnore]
    public Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>>? Send { get; init; }
    /// <inheritdoc/>
    public override string ToString() => Namespace;
}

/// <summary>Declare local access and any reviewed tool hints explicitly.</summary>
public sealed record FederatedTool(bool Public = false, string[]? Scopes = null, bool RequiresApproval = false, JsonObject? Annotations = null);

/// <summary>Selected remote tools and their locally enforced access rules.</summary>
public sealed record FederatedMcp(string Namespace, string Url, IReadOnlyDictionary<string, FederatedTool> Tools,
    string ProtocolVersion = "2025-11-25", bool AllowLoopback = false, int? TimeoutMs = null)
    : FederationSource(Namespace, Url, AllowLoopback, TimeoutMs)
{
    /// <inheritdoc/>
    public override string ToString() => Namespace;
}

/// <summary>Selected agent skills and the local authorization requirement for the peer.</summary>
public sealed record FederatedA2A(string Namespace, string Url, string[] Skills, bool Public = false, string[]? Scopes = null,
    string Version = "0.3", string? CardUrl = null, bool AllowLoopback = false, int? TimeoutMs = null)
    : FederationSource(Namespace, Url, AllowLoopback, TimeoutMs)
{
    /// <inheritdoc/>
    public override string ToString() => Namespace;
}

/// <summary>Use a fixed toggle or an asynchronous switch. An empty allowlist denies all origins.</summary>
public sealed record FederationControls(string[]? AllowedOrigins = null, bool? Enabled = null,
    Func<CancellationToken, ValueTask<bool>>? Check = null, Action<JsonObject>? OnEvent = null);

/// <summary>Operator selection, optional private recorder and state for opaque remote handles.</summary>
public sealed record FederationOptions(FederatedMcp[]? Mcp = null, FederatedA2A[]? A2A = null,
    FederationControls? Controls = null, FederationInventory? Inventory = null, IStateStore? Store = null);

/// <summary>Build a local gateway with explicitly selected MCP and A2A peers.</summary>
public static partial class Federation
{
    internal static ArgumentException Invalid() => new("Invalid federation declaration or inventory");
    internal static void Check([System.Diagnostics.CodeAnalysis.DoesNotReturnIf(false)] bool valid)
    {
        if (!valid) throw Invalid();
    }
    private static bool Hint(string name) => name is "readOnlyHint" or "openWorldHint" or "destructiveHint" or "idempotentHint";
    private static Uri Endpoint(string value, bool loopback = false)
    {
        Check(value != null && !Regex.IsMatch(value, @"[\\\s#\x00-\x1f]") && !value.Contains('*') &&
            Uri.TryCreate(value, UriKind.Absolute, out _));
        var target = new Uri(value);
        Check(target.UserInfo.Length == 0 && target.Host.Length != 0 && !target.Authority.Contains('%') &&
            (target.Scheme == "https" || loopback && target.Scheme == "http" && target.Host is "localhost" or "127.0.0.1" or "[::1]"));
        return target;
    }
    private static string Origin(Uri u) => u.GetLeftPart(UriPartial.Authority);
    internal sealed partial class Peer(FederationSource source, Uri url, Uri? card, FederationControls controls)
    {
        internal FederationSource Spec { get; } = source;
        internal FederationControls Policy { get; } = controls;
        internal Uri Url { get; } = url;
        internal Uri? Card { get; } = card;
        internal string Protocol => Spec is FederatedMcp ? "mcp" : "a2a";
        internal string Version => Spec is FederatedMcp m ? m.ProtocolVersion : ((FederatedA2A)Spec).Version;
        internal string Prefix => Spec.Namespace + "__";
        internal readonly List<GatewayTool> Tools = [];
        internal readonly List<JsonObject> Skills = [];
        internal FederationInventory? Inventory;
        internal JsonObject? Record;
        internal void Update(Action<JsonObject> set)
        {
            if (Inventory != null) lock (Inventory.Sync) set(Record!);
        }
    }

    private static Peer[] Prepare(GatewayOptions o, FederationOptions f)
    {
        var c = f.Controls ?? new();
        Check(c.Enabled == null || c.Check == null);
        var origins = new HashSet<string>(StringComparer.Ordinal);
        foreach (var raw in c.AllowedOrigins ?? [])
        {
            Check(Regex.IsMatch(raw, @"^https://[^/?#@\\*\s]+/?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant));
            var u = Endpoint(raw);
            Check(!IPAddress.TryParse(u.Host, out var ip) || PublicHttps.Allowed(ip));
            origins.Add(Origin(u));
        }
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var skills = (o.A2A?.Skills ?? []).Select(v => AgentGateway.Str(v?["id"])).ToHashSet();
        var peers = new List<Peer>();
        void Access(bool open, string[]? scopes)
        {
            Check(open && scopes == null || !open && scopes is { Length: > 0 } && !scopes.Any(string.IsNullOrWhiteSpace)
                && scopes.Distinct(StringComparer.Ordinal).Count() == scopes.Length
                && (o.Keys?.Length > 0 || o.Verify != null || o.OAuth != null || o.Authenticators?.Length > 0));
        }
        foreach (var source in (f.Mcp ?? []).Cast<FederationSource>().Concat(f.A2A ?? []))
        {
            var protocol = source is FederatedMcp ? "mcp" : "a2a";
            Check(!(o.Disabled ?? []).Contains(protocol) && source.TimeoutMs is not <= 0 &&
                Regex.IsMatch(source.Namespace, @"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}\z") && !source.Namespace.Contains("__")
                && seen.Add(protocol + ":" + source.Namespace));
            var endpoint = Endpoint(source.Url, source.AllowLoopback);
            Check(c.AllowedOrigins == null || source.Send == null && !source.AllowLoopback && origins.Contains(Origin(endpoint)));
            if (source is FederatedMcp m)
            {
                Check(m.ProtocolVersion is AgentGateway.Current or "2025-11-25" && m.Tools is { Count: > 0 });
                var tools = new Dictionary<string, FederatedTool>(StringComparer.Ordinal);
                foreach (var (name, policy) in m.Tools)
                {
                    Check(Regex.IsMatch(name, @"^[a-zA-Z0-9_.-]+\z") && name.Length + m.Namespace.Length + 2 <= 128 &&
                        (!policy.RequiresApproval || o.Approvals != null));
                    Access(policy.Public, policy.Scopes);
                    foreach (var (k, value) in policy.Annotations ?? new())
                        Check(k == "title" ? AgentGateway.Str(value) != null : Hint(k) && value is JsonValue v && v.TryGetValue<bool>(out _));
                    tools.Add(name, policy with { Scopes = policy.Scopes?.ToArray(), Annotations = policy.Annotations?.DeepClone().AsObject() });
                }
                peers.Add(new(m with { Tools = tools }, endpoint, null, c));
            }
            else if (source is FederatedA2A agent)
            {
                Access(agent.Public, agent.Scopes);
                Check(agent.Version is "0.3" or "1.0" && agent.Skills is { Length: > 0 });
                foreach (var key in agent.Skills)
                    Check(!string.IsNullOrWhiteSpace(key) && skills.Add(agent.Namespace + "__" + key));
                var path = agent.CardUrl ?? "/.well-known/agent-card.json";
                Check(!Regex.IsMatch(path, @"[\\#\s]"));
                var card = Endpoint(new Uri(endpoint, path).AbsoluteUri, agent.AllowLoopback);
                Check(Origin(endpoint) == Origin(card));
                peers.Add(new(agent with { Skills = [.. agent.Skills], Scopes = agent.Scopes?.ToArray() }, endpoint, card, c));
            }
        }
        return [.. peers];
    }

    /// <summary>Validate selection without invoking credentials, the switch, or discovery.</summary>
    public static JsonObject Plan(GatewayOptions options, FederationOptions federation, FederationReview review)
    {
        var inventory = new FederationInventory(review);
        inventory.Begin(options, Prepare(options, federation));
        return inventory.Plan();
    }

    /// <summary>Publish only after discovery succeeds. A disabled switch returns a gateway with local services only.</summary>
    public static async Task<AgentGateway> CreateGatewayAsync(GatewayOptions options, FederationOptions federation,
        CancellationToken token = default)
    {
        var peers = Prepare(options, federation);
        var status = "failed";
        federation.Inventory?.Begin(options, peers);
        try
        {
            token.ThrowIfCancellationRequested();
            if (peers.Length == 0 || !await StartAsync(peers, token))
            {
                token.ThrowIfCancellationRequested();
                var local = new AgentGateway(options);
                status = peers.Length == 0 ? "ready" : "disabled";
                return local;
            }
            await Task.WhenAll(peers.Select(async p =>
            {
                try
                {
                    if (p.Spec is FederatedMcp) await p.DiscoverToolsAsync(token);
                    else await p.DiscoverSkillsAsync(token);
                }
                catch (Exception error)
                {
                    p.Update(v => v["status"] = "failed");
                    if (error is OutboundHttp.InvalidHeader) throw;
                    token.ThrowIfCancellationRequested();
                    throw new InvalidOperationException("Federation discovery failed for " + p.Spec.Namespace);
                }
            }));
            var agents = peers.Where(p => p.Spec is FederatedA2A).ToArray();
            if (agents.Length > 0) options = options with { A2A = MountAgents(options.A2A ?? new(), agents, federation.Store ?? new MemoryStore(pruneInterval: TimeSpan.Zero)) };
            var gateway = new AgentGateway(options);
            foreach (var peer in peers.Where(p => p.Spec is FederatedMcp))
                gateway.Use("federation:" + peer.Spec.Namespace, api => peer.Tools.ForEach(api.Tool));
            status = "ready";
            return gateway;
        }
        finally { federation.Inventory?.Finish(status); }
    }
}

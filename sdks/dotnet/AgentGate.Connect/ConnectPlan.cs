using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

/// <summary>A validation failure with a diagnostic safe to show in the local CLI.</summary>
public sealed class ConnectConfigurationException : ArgumentException
{
    internal ConnectConfigurationException(string message) : base(message) { }
}

/// <summary>
/// Read a version 1 Connect declaration. Configuration files are trusted local files.
/// Peer discovery starts only with CreateGatewayAsync. No service token is read in offline mode.
/// </summary>
public sealed partial class ConnectPlan
{
    private const int Limit = 1 << 20;
    private const string Common = "namespace url tokenEnv timeoutMs allowLoopback ";
    private readonly string directory;
    private readonly Func<string, string?>? env;
    private readonly HashSet<string> namespaces = new(StringComparer.Ordinal);
    private readonly HashSet<string> secrets = new(StringComparer.Ordinal);
    private readonly List<GatewayKey> clients = [];
    private readonly List<GatewayTool> operations = [];
    private readonly GatewayOptions options;
    private readonly FederationOptions federation;

    /// <summary>Listen on the explicitly configured site port, or 3000.</summary>
    public int Port { get; }

    internal static void Require([System.Diagnostics.CodeAnalysis.DoesNotReturnIf(false)] bool condition,
        string message = "Invalid Connect declaration. Check the configuration against the selected contracts.")
    {
        if (!condition) throw new ConnectConfigurationException(message);
    }

    internal static JsonObject Object(JsonNode? n, string? keys = null)
    {
        var value = n as JsonObject ?? throw new ConnectConfigurationException("Expected a configuration object.");
        if (keys != null) Require(value.All(e => keys.Split(' ').Contains(e.Key)), "Unknown field in configuration.");
        return value;
    }

    internal static IEnumerable<JsonNode?> Items(JsonObject source, string field, bool optional = false)
    {
        if (optional && !source.ContainsKey(field)) return [];
        return source[field] is JsonArray { Count: <= 64 } values ? values : throw new ConnectConfigurationException("Expected a configuration list with at most 64 entries.");
    }

    internal static string Text(JsonNode? node, int max = 128, string? pattern = null)
    {
        var s = Str(node);
        Require(!string.IsNullOrEmpty(s) && s.Length <= max && s == s.Trim() && !Regex.IsMatch(s, @"[\x00-\x1f\x7f]"));
        if (pattern != null) Require(Regex.IsMatch(s, @"\A(?:" + pattern + @")\z", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(250)));
        return s;
    }

    internal static int Number(JsonObject o, string key, int max, int fallback = 0)
    {
        if (!o.ContainsKey(key) && fallback > 0) return fallback;
        var diagnostic = $"Expected an integer from 1 to {max} in {key}.";
        Require(o[key]?.GetValueKind() == JsonValueKind.Number, diagnostic);
        double n = (double)o[key]!;
        Require(n >= 1 && n <= max && n == Math.Floor(n), diagnostic);
        return (int)n;
    }

    private static string[] List(JsonObject obj, string key, bool scopes = false)
    {
        var list = Items(obj, key).Select(x => scopes ? Text(x, 96, @"[A-Za-z0-9][A-Za-z0-9._:-]*") : Text(x)).ToArray();
        Require(list.Length > 0 && list.Distinct(StringComparer.Ordinal).Count() == list.Length);
        return list;
    }

    private static JsonObject Parse(ReadOnlySpan<byte> input)
    {
        Require(input.Length <= Limit);
        return Object(JsonNode.Parse(input, documentOptions: new JsonDocumentOptions { MaxDepth = 128, AllowDuplicateProperties = false }));
    }

    internal static JsonObject Read(string path)
    {
        FileInfo info = new(path);
        Require(info.Exists, "Configuration or referenced JSON file not found.");
        Require((info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory | FileAttributes.Device)) == 0 && info.Length <= Limit,
            "Use a regular configuration file of at most 1 MiB.");
        using var f = info.OpenRead();
        byte[] bytes = new byte[checked((int)info.Length)];
        f.ReadExactly(bytes);
        Require(f.ReadByte() == -1);
        return Parse(bytes);
    }

    private JsonObject Adjacent(JsonNode? node) =>
        Read(Path.Combine(directory, Text(node, 125, @"[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.json")));

    private string Secret(JsonNode? name)
    {
        var key = Text(name, 128, "AGENTGATE_[A-Z][A-Z0-9_]{0,95}");
        var value = env == null ? "offline-configuration-validation-" + key : env(key);
        Require(value != null && Regex.IsMatch(value, @"\A[A-Za-z0-9._~+/-]{32,2048}={0,2}\z"),
            $"Missing or invalid credential in {key}.");
        Require(secrets.Add(value), "Each source and client must use a distinct credential.");
        return value;
    }

    internal static Uri Address(JsonNode? node, bool site = false)
    {
        var s = Text(node, 2048);
        Require(Regex.IsMatch(s, @"^https?://[^/?#@\\\s*%]+(/|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)
            && !Regex.IsMatch(s, @"[?#\\\s]"));
        var u = new Uri(s, UriKind.Absolute);
        Require(u.Port > 0 && u.UserInfo.Length == 0 && (!site || u.AbsolutePath == "/"));
        if (u.Scheme == "http") Require(u.Host is "127.0.0.1" or "[::1]" || (site && u.Host == "localhost"));
        else if (!site)
        {
            Require(u.IdnHost.TrimEnd('.') != "localhost");
            if (IPAddress.TryParse(u.IdnHost, out var addr)) Require(PublicHttps.Allowed(addr));
        }
        return u;
    }

    private static readonly HttpClient Pinned = PublicHttps.Create();
    private static readonly HttpClient Local = OutboundHttp.Client();

    private sealed record Source(string Name, Uri Url, int Timeout, string? Token)
    {
        public override string ToString() => Name;
        public bool Loopback => Url.Scheme == "http";
        public Task<HttpResponseMessage> Send(HttpRequestMessage request, CancellationToken cancellation)
        {
            var u = request.RequestUri;
            Require(u != null && u.GetLeftPart(UriPartial.Authority) == Url.GetLeftPart(UriPartial.Authority)
                && u.UserInfo == "" && u.Fragment == "");
            if (Token != null) request.Headers.Authorization = new("Bearer", Token);
            return (Loopback ? Local : Pinned).SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellation);
        }
    }

    private Source Peer(JsonObject value)
    {
        var name = Text(value["namespace"], 48, @"[a-zA-Z0-9][a-zA-Z0-9_-]*");
        Require(!name.Contains("__") && namespaces.Add(name), "Duplicate or invalid source namespace.");
        var url = Address(value["url"]);
        Require((value.ContainsKey("allowLoopback") ? (bool)value["allowLoopback"]! : false) == (url.Scheme == "http"),
            "Local HTTP sources require allowLoopback. HTTPS sources must omit it or set it to false.");
        return new(name, url, Number(value, "timeoutMs", 60000, 10000), value.ContainsKey("tokenEnv") ? Secret(value["tokenEnv"]) : null);
    }

    private FederatedTool Access(JsonObject value)
    {
        if (value.ContainsKey("public"))
        {
            Require(Bool(value["public"]) && !value.ContainsKey("scopes"), "Choose either public: true or explicit scopes.");
            return new(Public: true);
        }
        Require(value.ContainsKey("scopes"), "Specify public: true or explicit scopes for each tool or agent.");
        var scopes = List(value, "scopes", true);
        Require(clients.Any(c => scopes.All(c.Scopes!.Contains)), "No configured client grants the required scopes.");
        return new(Scopes: scopes);
    }

    private Dictionary<string, FederatedTool> Policies(JsonNode? node)
    {
        var map = Object(node);
        Require(map.Count is > 0 and <= 128, "Select between 1 and 128 tools or operations.");
        Dictionary<string, FederatedTool> result = new(StringComparer.Ordinal);
        foreach (var (name, policy) in map)
        {
            Text(name, 78, @"[a-zA-Z0-9][a-zA-Z0-9_.-]*");
            var raw = Object(policy, "public scopes annotations");
            var access = Access(raw);
            if (raw.ContainsKey("annotations"))
            {
                var hints = Object(raw["annotations"], "readOnlyHint destructiveHint idempotentHint openWorldHint");
                Require(hints.All(kv => kv.Value is JsonValue v && v.TryGetValue<bool>(out _)));
                access = access with { Annotations = Copy(hints) };
            }
            result.Add(name, access);
        }
        return result;
    }

    /// <summary>Validate every file. By default read the named environment variables without contacting a peer.</summary>
    public ConnectPlan(string path, bool offline = false, Func<string, string?>? environment = null)
    {
        directory = Path.GetDirectoryName(Path.GetFullPath(path))!;
        env = offline ? null : environment ?? Environment.GetEnvironmentVariable;
        var config = Object(Read(path), "version site clients rateLimit instructions mcp a2a openapi");
        Number(config, "version", 1);
        var site = Object(config["site"], "name url description");
        var origin = Address(site["url"], true);
        Port = origin.IsDefaultPort ? 3000 : origin.Port;
        foreach (var item in Items(config, "clients", true))
        {
            var client = Object(item, "name keyEnv scopes");
            var name = Text(client["name"]);
            Require(!clients.Any(c => c.Name == name), "Duplicate client name.");
            clients.Add(new(Secret(client["keyEnv"]), name, List(client, "scopes", true)));
        }
        var rate = config.ContainsKey("rateLimit") ? Object(config["rateLimit"], "max windowMs trustProxy") : new JsonObject();
        Require(!rate.ContainsKey("trustProxy") || rate["trustProxy"] is JsonValue flag && flag.TryGetValue<bool>(out _));
        List<FederatedMcp> mcp = [];
        List<FederatedA2A> a2a = [];
        foreach (var entry in Items(config, "mcp", true))
        {
            var raw = Object(Str(entry) != null ? Adjacent(entry) : entry, Common + "tools protocolVersion");
            var source = Peer(raw);
            mcp.Add(new(source.Name, source.Url.AbsoluteUri, Policies(raw["tools"]),
                raw.ContainsKey("protocolVersion") ? Text(raw["protocolVersion"]) : "2025-11-25",
                source.Loopback, source.Timeout)
            { Send = source.Send });
        }
        foreach (var entry in Items(config, "a2a", true))
        {
            var raw = Object(entry, Common + "skills cardUrl version public scopes");
            var source = Peer(raw);
            var access = Access(raw);
            a2a.Add(new(source.Name, source.Url.AbsoluteUri, List(raw, "skills"), access.Public, access.Scopes,
                raw.ContainsKey("version") ? Text(raw["version"]) : "0.3",
                raw.ContainsKey("cardUrl") ? Text(raw["cardUrl"], 512, @"/(?!/)[a-zA-Z0-9._/-]+") : "/.well-known/agent-card.json",
                source.Loopback, source.Timeout)
            { Send = source.Send });
        }
        foreach (var entry in Items(config, "openapi", true))
        {
            var raw = Object(entry, Common + "document operations");
            Import(Adjacent(raw["document"]), Peer(raw), Policies(raw["operations"]));
        }
        Require(namespaces.Count > 0, "Configure at least one MCP, A2A or OpenAPI source.");
        secrets.Clear();
        List<string> disabled = [];
        if (mcp.Count + operations.Count == 0) disabled.Add("mcp");
        if (a2a.Count == 0) disabled.Add("a2a");
        options = new(Text(site["name"]), origin.GetLeftPart(UriPartial.Authority),
            site.ContainsKey("description") ? Text(site["description"], 1024) : "",
            Instructions: config.ContainsKey("instructions") ? Text(config["instructions"], 4096) : null,
            Disabled: [.. disabled], Keys: [.. clients], Guides: new(true, true, true, true), WebMcp: new("omit"),
            RateLimit: new RateLimiter(Number(rate, "max", 1000000, 120), Number(rate, "windowMs", 86400000, 60000), trustProxy: Bool(rate["trustProxy"])));
        federation = new([.. mcp], [.. a2a]);
        Federation.Plan(options, federation, new("connect"));
    }

    internal static GatewayOptions LocalListener(GatewayOptions o, IPEndPoint? listener)
    {
        if (listener == null || !listener.Address.Equals(IPAddress.Loopback) && !listener.Address.Equals(IPAddress.IPv6Loopback)) return o;
        var authority = listener.ToString();
        var localhost = "localhost:" + listener.Port.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return o with
        {
            AllowedHosts = [authority, localhost],
            Origins = [new Uri("http://" + authority).GetLeftPart(UriPartial.Authority),
                new Uri("http://" + localhost).GetLeftPart(UriPartial.Authority)]
        };
    }

    /// <summary>Import all approved peers, register selected API tools and serve the negotiated guide at /.</summary>
    public async Task<AgentGateway> CreateGatewayAsync(CancellationToken cancellation = default, IPEndPoint? listener = null)
    {
        Require(env != null);
        var gateway = await Federation.CreateGatewayAsync(LocalListener(options, listener), federation, cancellation);
        foreach (var tool in operations) gateway.Tool(tool);
        AddHome(gateway, !options.Disabled!.Contains("mcp"), !options.Disabled!.Contains("a2a"));
        return gateway;
    }

    internal static void AddHome(AgentGateway gateway, bool mcp, bool a2a)
    {
        var head = gateway.HeadTags(true, "/agents.md");
        var links = "<a href=\"/agents\">Agent guide</a> · ";
        if (mcp)
        {
            head += "\n<script defer src=\"/webmcp.js\"></script>";
            links += "<a href=\"/mcp\">MCP endpoint</a> · <a href=\"/mcp/server-card\">MCP connection card</a> · "
                + "<a href=\"/.well-known/mcp-server-card.json\">MCP tool card</a> · ";
        }
        if (a2a) links += "<a href=\"/.well-known/agent-card.json\">A2A agent card</a> · ";
        gateway.Document("/", async (c, _) =>
        {
            gateway.DiscoveryHeaders(c.Response.Headers, true, new("/agents.md"));
            if (PrefersMarkdown(c.Request.Headers.Accept))
                await MarkdownPageAsync(c, gateway.AgentsMarkdown(), true);
            else
            {
                c.Response.ContentType = "text/html; charset=utf-8";
                if (!HttpMethods.IsHead(c.Request.Method)) await c.Response.WriteAsync(gateway.AgentsPage()
                    .Replace("</head>", head + "\n</head>").Replace("<footer>", "<footer>" + links), c.RequestAborted);
            }
        });
    }
}

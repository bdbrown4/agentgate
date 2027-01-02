using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;

namespace AgentGate.Connect;

/// <summary>A single discovery target.</summary>
public sealed record DiscoveryLink(string Href, string Rel, string Type = "", string Title = "");

public sealed partial class AgentGateway
{
    private const string CatalogPath = "/.well-known/ai-catalog.json", AgentCardPath = "/.well-known/agent-card.json",
        OldAgent = "/.well-known/agent.json", ToolCardPath = "/.well-known/mcp-server-card.json",
        ConnectionPath = "/mcp/server-card", ConnectionAlias = "/.well-known/mcp/server-card.json",
        CatalogType = AiCatalogType, AgentType = A2AAgentCardType, CardType = McpServerCardType;
    /// <summary>Media type for AI catalogs.</summary>
    public const string AiCatalogType = "application/ai-catalog+json";
    /// <summary>Media type for A2A agent cards.</summary>
    public const string A2AAgentCardType = "application/a2a-agent-card+json";
    /// <summary>Media type for MCP cards.</summary>
    public const string McpServerCardType = "application/mcp-server-card+json";
    /// <summary>Schema for the public MCP connection card used by registry export.</summary>
    public const string ServerCardSchemaUrl = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
    private readonly string serverCardUrl;
    /// <summary>The public connection card URL advertised in the catalog.</summary>
    public string McpServerCardUrl() => serverCardUrl;
    private static readonly HashSet<string> Reserved = [CatalogPath, AgentCardPath, OldAgent, ToolCardPath,
        ConnectionPath, ConnectionAlias, "/mcp", "/a2a", "/webmcp.js", "/health"];

    private static (double Q, bool Explicit) Preference(string? accept, string type)
    {
        if (string.IsNullOrEmpty(accept)) accept = "*/*";
        int best = -1;
        double quality = 0;
        foreach (var section in SplitField(accept.ToLowerInvariant(), ',', false))
        {
            var parts = SplitField(section, ';', false).Select(s => s.Trim()).ToArray();
            var level = parts[0] == type ? 2 : parts[0] == type.Split('/')[0] + "/*" ? 1 : parts[0] == "*/*" ? 0 : -1;
            if (level < 0 || level < best) continue;
            best = level;
            var field = parts.Skip(1).FirstOrDefault(p => p.Contains('=') && p[..p.IndexOf('=')].Trim() == "q");
            var raw = field == null ? "1" : field[(field.IndexOf('=') + 1)..].Trim();
            quality = Regex.IsMatch(raw, @"\A(?:0(?:\.[0-9]{0,3})?|\.[0-9]{1,3}|1(?:\.0{0,3})?)\z", RegexOptions.NonBacktracking)
                && double.TryParse(raw, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var parsed) ? parsed : 0;
        }
        return (quality, best == 2);
    }

    /// <summary>HTML wins ties and wildcard requests.</summary>
    public static bool PrefersMarkdown(string? accept) => Preference(accept, "text/markdown").Q > Preference(accept, "text/html").Q;

    /// <summary>Merge Vary values without duplicate names.</summary>
    public static string MergeVary(params string[] fields)
    {
        var tokens = fields.SelectMany(f => f.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            .Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        return tokens.Contains("*") ? "*" : string.Join(", ", tokens);
    }

    /// <summary>Estimated number of tokens in the final UTF-8 text.</summary>
    public static int EstimateMarkdownTokens(string text) => (Encoding.UTF8.GetByteCount(text) + 3) / 4;

    private static Task TextAsync(HttpContext c, string text, string type)
    {
        c.Response.ContentType = type + "; charset=utf-8";
        return HttpMethods.IsHead(c.Request.Method) ? Task.CompletedTask : c.Response.WriteAsync(text, c.RequestAborted);
    }

    /// <summary>Write a Markdown response with content negotiation and optional token estimate.</summary>
    public static Task MarkdownPageAsync(HttpContext c, string text, bool tokens = false, bool negotiated = true,
        Func<string, long>? countTokens = null)
    {
        var h = c.Response.Headers;
        if (negotiated) h.Vary = MergeVary(h.Vary.ToString(), "Accept");
        if (countTokens != null || tokens)
            SetMarkdownCount(h, text, countTokens ?? (body => EstimateMarkdownTokens(body)));
        return TextAsync(c, text, "text/markdown");
    }

    private string ResolvePublic(string value)
    {
        if (value.IndexOfAny(['\\', '"', '<', '>']) >= 0 || value.Any(c => char.IsControl(c) || char.IsWhiteSpace(c)) ||
            value.StartsWith("//", StringComparison.Ordinal) ||
            !Uri.TryCreate(new Uri(Absolute("/")), value, out var parsed) ||
            parsed.Scheme is not ("http" or "https") || !string.IsNullOrEmpty(parsed.UserInfo))
            throw new ArgumentException("Invalid discovery URL.");
        try { return AsciiHost(parsed).AbsoluteUri; }
        catch (UriFormatException) { throw new ArgumentException("Invalid discovery host."); }
    }

    /// <summary>Append to the site's existing robots.txt policy.</summary>
    public string RobotsTxt() => $"# Agent discovery\nAgentmap: {Absolute(CatalogPath)}\n";

    /// <summary>Published AI catalog. The MCP URL points to the public connection card.</summary>
    public JsonObject Catalog()
    {
        JsonArray items = [];
        void Add(string key, string label, string text, string type, string target)
        {
            items.Add(new JsonObject
            {
                ["identifier"] = $"urn:air:{origin.Host}:gateway:{key}",
                ["displayName"] = label,
                ["description"] = text,
                ["type"] = type,
                ["url"] = target
            });
        }
        if (Enabled("mcp")) Add("mcp", options.Name + " MCP server",
            "Model Context Protocol server (Streamable HTTP) exposing this site's tools.", CardType,
            McpServerCardUrl());
        if (Enabled("a2a")) Add("a2a", options.Name + " A2A agent", "Agent-to-Agent endpoint for delegated tasks.",
            AgentType, Absolute(AgentCardPath));
        if (Enabled("llmsTxt")) Add("llms-txt", "llms.txt", "Markdown map of this site for language models.",
            "text/markdown", Absolute("/llms.txt"));
        foreach (var x in options.CatalogEntries ?? []) items.Add(x?.DeepClone());
        return new()
        {
            ["specVersion"] = options.CatalogVersion,
            ["entries"] = items,
            ["host"] = new JsonObject { ["displayName"] = options.Name, ["identifier"] = origin.Host }
        };
    }

    private JsonObject CardBase() => new()
    {
        ["name"] = options.ServerName ?? options.Name,
        ["version"] = options.Version,
        ["description"] = options.Description.Length > 0 ? options.Description : $"MCP server for {options.Name}.",
        ["protocolVersion"] = Current,
        ["supportedProtocolVersions"] = Strings(versions),
        ["transport"] = new JsonObject { ["type"] = "streamable-http", ["url"] = Absolute("/mcp") },
        ["capabilities"] = Capabilities()
    };

    /// <summary>Return only descriptors visible to this caller.</summary>
    public JsonObject ToolCard(Principal? caller = null)
    {
        var card = CardBase();
        foreach (var kind in entries.Keys)
        {
            var list = Visible(kind, caller);
            if (list.Count == 0) card["capabilities"]!.AsObject().Remove(kind);
            card[kind] = list;
        }
        return card;
    }

    /// <summary>Public connection information with no private capability names.</summary>
    public JsonObject ConnectionCard()
    {
        var card = CardBase();
        var name = Str(card["name"])!;
        if (options.ServerName is null || name.Length > 200 || !Regex.IsMatch(name, @"\A[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+\z"))
        {
            var slug = Regex.Replace(name.ToLowerInvariant(), "[^a-z0-9._-]+", "-").Trim('-', '.');
            if (slug.Length > 60) slug = slug[..60];
            card["name"] = string.Join(".", origin.Host.Split('.').Reverse()) + "/" + (slug.Length == 0 ? "mcp" : slug);
        }
        var desc = Str(card["description"])!.Trim();
        card["description"] = desc.Length == 0 ? "MCP server." : string.Concat(desc.EnumerateRunes().Take(100)).Trim();
        card["$schema"] = ServerCardSchemaUrl;
        card["remotes"] = new JsonArray(new JsonObject
        {
            ["type"] = "streamable-http",
            ["url"] = Absolute("/mcp"),
            ["supportedProtocolVersions"] = Strings(versions)
        });
        return card;
    }

    private static readonly Lazy<string> BrowserCode = BrowserAsset("AgentGate.WebMcp.js");
    private static readonly Lazy<string> Loader = BrowserAsset("AgentGate.WebMcp.mjs");

    /// <summary>Standalone browser ES module exporting loadWebMcp and webMcpManager. Serve as text/javascript.</summary>
    public static string WebMcpLoader() => Loader.Value;

    private static Lazy<string> BrowserAsset(string name) => new(() =>
    {
        using var input = typeof(AgentGateway).Assembly.GetManifestResourceStream(name)!;
        using var reader = new StreamReader(input, Encoding.UTF8);
        return reader.ReadToEnd();
    });

    /// <summary>Generate a standalone, inline-safe WebMCP bridge from the anonymous schema set.</summary>
    public string WebMcpScript()
    {
        var tools = new JsonArray();
        var config = new JsonObject();
        if (options.WebMcp != null)
        {
            config["credentials"] = options.WebMcp.Credentials;
            config["result"] = options.WebMcp.Result;
        }
        foreach (var item in Visible("tools").OfType<JsonObject>())
        {
            var tool = new JsonObject
            {
                ["name"] = Str(item["name"]),
                ["description"] = Str(item["description"]) is { Length: > 0 } s ? s : Str(item["title"]) ?? Str(item["name"]),
                ["inputSchema"] = item["inputSchema"]?.DeepClone()
            };
            if (item["title"] != null) tool["title"] = Str(item["title"]);
            if (options.WebMcp?.Result == "structured" && item["outputSchema"] != null)
                tool["outputSchema"] = item["outputSchema"]!.DeepClone();
            if (item["annotations"]?["readOnlyHint"] is { } hint)
                tool["annotations"] = new JsonObject { ["readOnlyHint"] = hint.DeepClone() };
            tools.Add(tool);
        }
        return BrowserCode.Value.Replace("__AGENTGATE_PUBLIC_CONFIG__", new JsonArray(Path("/mcp"), tools, config).ToJsonString());
    }

    private async Task<bool> DocumentAsync(HttpContext c, string path, Principal caller)
    {
        var h = c.Response.Headers;
        var accept = c.Request.Headers.Accept.ToString();
        switch (path)
        {
            case CatalogPath when Enabled("aiCatalog"):
                await JsonAsync(c, Catalog(), type: CatalogType);
                break;
            case ConnectionPath or ConnectionAlias when Enabled("aiCatalog") && Enabled("mcp"):
                h.CacheControl = "public, max-age=300";
                await JsonAsync(c, ConnectionCard(), type: CardType);
                break;
            case ToolCardPath when Enabled("aiCatalog") && Enabled("mcp"):
                h.CacheControl = "private, no-store";
                h.Vary = MergeVary(h.Vary.ToString(), "Authorization, X-API-Key");
                await JsonAsync(c, ToolCard(caller), type: CardType);
                break;
            case "/a2a" when Enabled("a2a"):
                h.Allow = "POST, OPTIONS";
                await JsonAsync(c, new JsonObject { ["error"] = "method_not_allowed", ["agentCard"] = Absolute(AgentCardPath) }, 405);
                break;
            case AgentCardPath or OldAgent when Enabled("a2a"):
                var json = Preference(accept, "application/json");
                var asJson = path == OldAgent || json.Explicit && json.Q > 0 && json.Q >= Preference(accept, AgentType).Q;
                if (path != OldAgent) h.Vary = MergeVary(h.Vary.ToString(), "Accept, A2A-Version");
                await JsonAsync(c, AgentCard(path != OldAgent && ModernAgent(c)), type: asJson ? "application/json" : AgentType);
                break;
            case "/webmcp.js" when Enabled("mcp"):
                await TextAsync(c, WebMcpScript(), "text/javascript");
                break;
            case "/agents" when options.Guides!.Agents:
                h.Vary = MergeVary(h.Vary.ToString(), "Accept");
                if (PrefersMarkdown(accept)) await MarkdownPageAsync(c, AgentsMarkdown(), options.Guides.Tokens,
                    countTokens: options.Guides.CountTokens);
                else await TextAsync(c, AgentsPage(), "text/html");
                break;
            case "/agents.md" when options.Guides!.AgentsMarkdown:
            case "/llms.txt" when Enabled("llmsTxt"):
                await MarkdownPageAsync(c, AgentsMarkdown(path == "/llms.txt"), options.Guides?.Tokens == true,
                    negotiated: false, countTokens: options.Guides?.CountTokens);
                break;
            default: return false;
        }
        return true;
    }
}

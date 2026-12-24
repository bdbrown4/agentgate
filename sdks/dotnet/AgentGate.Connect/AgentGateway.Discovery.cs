using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;

namespace AgentGate.Connect;

/// <summary>A single discovery target.</summary>
public sealed record DiscoveryLink(string Href, string Rel, string Type = "");

public sealed partial class AgentGateway
{
    private const string CatalogPath = "/.well-known/ai-catalog.json", AgentCardPath = "/.well-known/agent-card.json",
        OldAgent = "/.well-known/agent.json", ToolCardPath = "/.well-known/mcp-server-card.json",
        ConnectionPath = "/mcp/server-card", ConnectionAlias = "/.well-known/mcp/server-card.json",
        CatalogType = "application/ai-catalog+json", AgentType = "application/a2a-agent-card+json",
        CardType = "application/mcp-server-card+json";
    private static readonly HashSet<string> Reserved = [CatalogPath, AgentCardPath, OldAgent, ToolCardPath,
        ConnectionPath, ConnectionAlias, "/mcp", "/a2a", "/webmcp.js", "/health"];

    private static (double Q, bool Explicit) Preference(string? accept, string type)
    {
        if (string.IsNullOrEmpty(accept)) accept = "*/*";
        int best = -1;
        double quality = 0;
        foreach (var section in accept.ToLowerInvariant().Split(','))
        {
            var parts = section.Split(';', StringSplitOptions.TrimEntries);
            var level = parts[0] == type ? 2 : parts[0] == type.Split('/')[0] + "/*" ? 1 : parts[0] == "*/*" ? 0 : -1;
            if (level <= best) continue;
            best = level;
            var q = parts.FirstOrDefault(p => p.StartsWith("q=", StringComparison.Ordinal));
            quality = q == null ? 1 : double.TryParse(q[2..], NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture,
                out var parsed) && parsed is >= 0 and <= 1 ? parsed : 0;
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
    public static Task MarkdownPageAsync(HttpContext c, string text, bool tokens = false)
    {
        var h = c.Response.Headers;
        h.Vary = MergeVary(h.Vary.ToString(), "Accept");
        if (tokens) h["X-Markdown-Tokens"] = EstimateMarkdownTokens(text).ToString(CultureInfo.InvariantCulture);
        return TextAsync(c, text, "text/markdown");
    }

    private string ResolvePublic(string value)
    {
        if (value.IndexOfAny(['\\', '"', '<', '>']) >= 0 || value.Any(char.IsWhiteSpace) ||
            !Uri.TryCreate(new Uri(Absolute("/")), value, out var parsed) ||
            parsed.Scheme is not ("http" or "https") || !string.IsNullOrEmpty(parsed.UserInfo))
            throw new ArgumentException("Invalid discovery URL.");
        return parsed.AbsoluteUri;
    }

    /// <summary>Build the links once for both the HTML and HTTP representations.</summary>
    public IReadOnlyList<DiscoveryLink> DiscoveryLinks(bool absolute = false, string? markdownUrl = null, string? documentationUrl = null)
    {
        string Address(string relative) => absolute ? Absolute(relative) : Path(relative);
        List<DiscoveryLink> items = [];
        if (Enabled("llmsTxt")) items.Add(new(Address("/llms.txt"), "llms-txt", "text/markdown"));
        if (Enabled("aiCatalog")) items.Add(new(Address(CatalogPath), "ai-catalog", CatalogType));
        if (Enabled("mcp")) items.Add(new(Address("/mcp"), "mcp"));
        if (Enabled("a2a")) items.Add(new(Address("/a2a"), "a2a"));
        if (options.Guides!.Agents) items.Add(new(Address("/agents"), "service-doc", "text/html"));
        if (options.Guides.AgentsMarkdown) items.Add(new(Address("/agents.md"), "service-doc", "text/markdown"));
        if (documentationUrl != null) items.Add(new(ResolvePublic(documentationUrl), "service-doc", "text/html"));
        if (markdownUrl != null) items.Add(new(ResolvePublic(markdownUrl), "alternate", "text/markdown"));
        return items;
    }

    /// <summary>Escaped HTML link tags.</summary>
    public string HeadTags(bool absolute = false, string? markdownUrl = null) =>
        string.Join("\n", DiscoveryLinks(absolute, markdownUrl).Select(l =>
            $"<link rel=\"{l.Rel}\" href=\"{WebUtility.HtmlEncode(l.Href)}\"" + (l.Type == "" ? "" : $" type=\"{l.Type}\"") + ">"));

    /// <summary>Serialize the HTTP Link header.</summary>
    public string LinkHeader(bool absolute = false, string? markdownUrl = null) =>
        string.Join(", ", DiscoveryLinks(absolute, markdownUrl).Select(l =>
            $"<{l.Href}>; rel=\"{l.Rel}\"" + (l.Type == "" ? "" : $"; type=\"{l.Type}\"")));

    /// <summary>Append to the site's existing robots.txt policy.</summary>
    public string RobotsTxt() => $"# Agent discovery\nAgentmap: {Absolute(CatalogPath)}\n";

    /// <summary>Published AI catalog. The MCP URL points to the public connection card.</summary>
    public JsonObject Catalog()
    {
        JsonArray items = [];
        void Add(string key, string label, string text, string type, string target)
        {
            items.Add(new JsonObject { ["identifier"] = $"urn:air:{origin.Host}:gateway:{key}",
                ["displayName"] = label, ["description"] = text, ["type"] = type, ["url"] = target });
        }
        if (Enabled("mcp")) Add("mcp", options.Name + " MCP server",
            "Model Context Protocol server (Streamable HTTP) exposing this site's tools.", CardType,
            options.ServerCardUrl == null ? Absolute(ConnectionPath) : ResolvePublic(options.ServerCardUrl));
        if (Enabled("a2a")) Add("a2a", options.Name + " A2A agent", "Agent-to-Agent endpoint for delegated tasks.",
            AgentType, Absolute(AgentCardPath));
        if (Enabled("llmsTxt")) Add("llms-txt", "llms.txt", "Markdown map of this site for language models.",
            "text/markdown", Absolute("/llms.txt"));
        foreach (var x in options.CatalogEntries ?? []) items.Add(x?.DeepClone());
        return new() { ["specVersion"] = options.CatalogVersion, ["entries"] = items,
            ["host"] = new JsonObject { ["displayName"] = options.Name, ["identifier"] = origin.Host } };
    }

    private JsonObject CardBase() => new()
    {
        ["name"] = info["name"]!.DeepClone(), ["version"] = options.Version,
        ["description"] = options.Description.Length > 0 ? options.Description : $"MCP server for {options.Name}.",
        ["protocolVersion"] = Current, ["supportedProtocolVersions"] = Strings(versions),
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
        if (name.Length > 200 || !Regex.IsMatch(name, @"\A[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+\z"))
        {
            var slug = Regex.Replace(name.ToLowerInvariant(), "[^a-z0-9._-]+", "-").Trim('-');
            card["name"] = string.Join(".", origin.Host.Split('.').Reverse()) + "/" + (slug.Length == 0 ? "server" : slug);
        }
        var desc = Str(card["description"])!.Trim();
        card["description"] = string.Concat(desc.EnumerateRunes().Take(100)).Trim();
        card["$schema"] = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
        card["remotes"] = new JsonArray(new JsonObject { ["type"] = "streamable-http", ["url"] = Absolute("/mcp"),
            ["supportedProtocolVersions"] = Strings(versions) });
        return card;
    }

    private static readonly Lazy<string> BrowserCode = new(() =>
    {
        using var input = typeof(AgentGateway).Assembly.GetManifestResourceStream("AgentGate.WebMcp.js")!;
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
            var tool = new JsonObject { ["name"] = Str(item["name"]),
                ["description"] = Str(item["description"]) is { Length: > 0 } s ? s : Str(item["title"]) ?? Str(item["name"]),
                ["inputSchema"] = item["inputSchema"]?.DeepClone() };
            if (item["title"] != null) tool["title"] = Str(item["title"]);
            if (options.WebMcp?.Result == "structured" && item["outputSchema"] != null)
                tool["outputSchema"] = item["outputSchema"]!.DeepClone();
            if (item["annotations"]?["readOnlyHint"] is { } hint)
                tool["annotations"] = new JsonObject { ["readOnlyHint"] = hint.DeepClone() };
            tools.Add(tool);
        }
        return BrowserCode.Value.Replace("__AGENTGATE_PUBLIC_CONFIG__", new JsonArray(Path("/mcp"), tools, config).ToJsonString());
    }

    private static string EscapeMarkdown(string value) =>
        Regex.Replace(Regex.Replace(value, @"[\s\x00-\x1f\x7f]+", " ").Trim(), @"([\\`*{}\[\]()<>#+!|~])", @"\$1");

    /// <summary>Generate the public guide or llms.txt.</summary>
    public string AgentsMarkdown(bool llms = false)
    {
        var text = new StringBuilder($"# {EscapeMarkdown(options.Name)}\n\n> {EscapeMarkdown(options.Description)}\n\n## Connect\n\n");
        foreach (var l in DiscoveryLinks(true)) text.Append($"- [{l.Rel}]({l.Href})\n");
        var rich = !llms || options.Guides!.LlmsTxt;
        if (rich && Enabled("mcp"))
        {
            text.Append("\n## Tools\n\n");
            foreach (var tool in Visible("tools").OfType<JsonObject>())
                text.Append($"- {EscapeMarkdown(Str(tool["name"])!)}: {EscapeMarkdown(Str(tool["description"]) ?? "")}\n");
        }
        if (rich && options.Guides!.Facts != null)
        {
            text.Append("\n## Host facts\n\n");
            foreach (var (title, body) in options.Guides.Facts)
                text.Append($"- **{EscapeMarkdown(title)}**: {EscapeMarkdown(body)}\n");
        }
        return text.ToString();
    }

    /// <summary>Public HTML view. Credentials on a request never add private tools.</summary>
    public string AgentsPage()
    {
        var html = new StringBuilder("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">");
        var name = WebUtility.HtmlEncode(options.Name);
        html.Append($"{HeadTags(true)}<title>{name} for agents</title></head><body><main><h1>{name}</h1><p>{WebUtility.HtmlEncode(options.Description)}</p><h2>Connect</h2><ul>");
        foreach (var link in DiscoveryLinks(true)) html.Append($"<li><a href=\"{WebUtility.HtmlEncode(link.Href)}\">{link.Rel}</a></li>");
        html.Append("</ul><h2>Tools</h2><ul>");
        if (Enabled("mcp"))
            foreach (var t in Visible("tools").OfType<JsonObject>())
                html.Append($"<li><code>{WebUtility.HtmlEncode(Str(t["name"]))}</code> {WebUtility.HtmlEncode(Str(t["description"]))}</li>");
        html.Append("</ul>");
        if (options.Guides!.Facts != null)
            foreach (var (k, v) in options.Guides.Facts) html.Append($"<h2>{WebUtility.HtmlEncode(k)}</h2><p>{WebUtility.HtmlEncode(v)}</p>");
        return html.Append("</main></body></html>").ToString();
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
                h.Vary = MergeVary(h.Vary.ToString(), "Accept, A2A-Version");
                await JsonAsync(c, AgentCard(path != OldAgent && ModernAgent(c)), type: asJson ? "application/json" : AgentType);
                break;
            case "/webmcp.js" when Enabled("mcp"):
                await TextAsync(c, WebMcpScript(), "text/javascript");
                break;
            case "/agents" when options.Guides!.Agents:
                h.Vary = MergeVary(h.Vary.ToString(), "Accept");
                if (PrefersMarkdown(accept)) await MarkdownPageAsync(c, AgentsMarkdown(), options.Guides.Tokens);
                else await TextAsync(c, AgentsPage(), "text/html");
                break;
            case "/agents.md" when options.Guides!.AgentsMarkdown:
            case "/llms.txt" when Enabled("llmsTxt"):
                await MarkdownPageAsync(c, AgentsMarkdown(path == "/llms.txt"), options.Guides!.Tokens);
                break;
            default: return false;
        }
        return true;
    }
}

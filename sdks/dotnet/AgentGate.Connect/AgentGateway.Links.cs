using Microsoft.AspNetCore.Http;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Explicit public rewrites. Supply a page, even an empty one, to distinguish service documentation from a page alternate.</summary>
public sealed record DiscoveryPage(string? MarkdownUrl = null, IReadOnlyDictionary<string, string>? Links = null);

public sealed partial class AgentGateway
{
    /// <summary>Escape characters for a quoted HTML attribute or text node.</summary>
    public static string EscapeHtml(string raw) => raw.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;")
        .Replace("\"", "&quot;").Replace("'", "&#39;");

    private static IEnumerable<string> SplitField(string raw, char delimiter, bool angles)
    {
        bool quoted = false, bracket = false;
        int start = 0;
        for (int i = 0; i < raw.Length; i++)
        {
            char ch = raw[i];
            if (quoted && ch == '\\') i++;
            else if (!bracket && ch == '"') quoted = !quoted;
            else if (angles && !quoted && ch is '<' or '>') bracket = ch == '<';
            else if (!quoted && !bracket && ch == delimiter)
            {
                yield return raw[start..i];
                start = i + 1;
            }
        }
        yield return raw[start..];
    }

    /// <summary>Read links without treating quoted titles or URI commas as separators.</summary>
    public static IReadOnlyList<DiscoveryLink> ParseLinkHeader(string? value)
    {
        var entries = new List<DiscoveryLink>();
        foreach (var raw in SplitField(value ?? "", ',', true))
        {
            var item = raw.Trim();
            int end = item.IndexOf('>');
            if (!item.StartsWith('<') || end < 1) continue;
            var fields = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var pair in SplitField(item[(end + 1)..], ';', true))
            {
                int pos = pair.IndexOf('=');
                if (pos < 1) continue;
                var name = pair[..pos].Trim();
                var field = pair[(pos + 1)..].Trim();
                if (field.StartsWith('"'))
                {
                    if (field.Length < 2 || !field.EndsWith('"')) continue;
                    var decoded = new StringBuilder();
                    for (int j = 1; j < field.Length - 1; j++)
                    {
                        if (field[j] == '\\' && j < field.Length - 2) j++;
                        decoded.Append(field[j]);
                    }
                    field = decoded.ToString();
                }
                else if (field.Any(char.IsWhiteSpace)) continue;
                if (field.Length > 0) fields.TryAdd(name, field);
            }
            if (fields.TryGetValue("rel", out var rel))
                entries.Add(new(item[1..end], rel, fields.GetValueOrDefault("type", ""), fields.GetValueOrDefault("title", "")));
        }
        return entries;
    }

    /// <summary>Retain host-specific parameters. Add only previously missing relation and URL pairs.</summary>
    public static string MergeLinkHeader(string? existing, IEnumerable<DiscoveryLink> links)
    {
        var parts = SplitField(existing ?? "", ',', true).Select(s => s.Trim()).Where(s => s.Length > 0).ToList();
        var seen = ParseLinkHeader(existing).Select(l => (l.Rel.ToLowerInvariant(), l.Href)).ToHashSet();
        static string Quote(string s) => "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
        foreach (var item in links)
        {
            if (!seen.Add((item.Rel.ToLowerInvariant(), item.Href))) continue;
            var line = "<" + item.Href + ">; rel=" + Quote(item.Rel);
            if (item.Type.Length > 0) line += "; type=" + Quote(item.Type);
            if (item.Title.Length > 0) line += "; title=" + Quote(item.Title);
            if (line.IndexOfAny(['\r', '\n']) >= 0) throw new ArgumentException("Invalid Link header.");
            parts.Add(line);
        }
        return string.Join(", ", parts);
    }

    private string PageUrl(string raw, bool absolute)
    {
        bool path = raw.StartsWith('/') && !raw.StartsWith("//", StringComparison.Ordinal);
        if (raw.Any(char.IsControl) || !path && !raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase) &&
            !raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) throw new ArgumentException("Invalid discovery URL.");
        var u = new Uri(ResolvePublic(raw));
        if (path && u.AbsolutePath.StartsWith("//", StringComparison.Ordinal))
            throw new ArgumentException("Invalid discovery path after URL normalization.");
        return path && !absolute ? u.PathAndQuery + u.Fragment : u.AbsoluteUri;
    }

    /// <summary>Resolve the enabled surface names and their public URLs.</summary>
    public Dictionary<string, string> DiscoveryTargets(bool absolute = false, DiscoveryPage? page = null)
    {
        var targets = new Dictionary<string, string>();
        void Add(bool enabled, string key, string path)
        {
            if (enabled) targets[key] = page?.Links?.TryGetValue(key, out var link) == true ? PageUrl(link, absolute)
                : absolute ? Absolute(path) : Path(path);
        }
        Add(Enabled("llmsTxt"), "llmsTxt", "/llms.txt");
        Add(Enabled("aiCatalog"), "aiCatalog", CatalogPath);
        Add(options.Guides!.Agents, "agents", "/agents");
        Add(options.Guides.AgentsMarkdown, "agentsMarkdown", "/agents.md");
        Add(Enabled("mcp"), "mcp", "/mcp");
        Add(Enabled("a2a"), "a2a", "/a2a");
        return targets;
    }

    /// <summary>Build typed discovery entries for HTML or HTTP.</summary>
    public IReadOnlyList<DiscoveryLink> DiscoveryLinks(bool absolute = false, string? markdownUrl = null,
        string? documentationUrl = null, DiscoveryPage? page = null, bool head = false)
    {
        if (page == null && (markdownUrl != null || documentationUrl != null)) page = new(markdownUrl);
        else if (page is { MarkdownUrl: null } && markdownUrl != null) page = page with { MarkdownUrl = markdownUrl };
        var targets = DiscoveryTargets(absolute, page);
        var items = new List<DiscoveryLink>();
        bool legacy = head && page == null;
        var guide = page == null ? "alternate" : "service-doc";
        void Add(string key, string rel, string type = "", string title = "")
        {
            if (targets.TryGetValue(key, out var value)) items.Add(new(value, rel, type, title));
        }
        if (legacy) Add("aiCatalog", "ai-catalog", CatalogType);
        else Add("llmsTxt", "llms-txt", "text/markdown");
        Add("agents", guide, "text/html", "Agent guide");
        Add("agentsMarkdown", guide, "text/markdown", "Agent guide (Markdown)");
        if (legacy) Add("llmsTxt", "llms-txt", "text/markdown");
        else
        {
            Add("aiCatalog", "ai-catalog", CatalogType);
            Add("mcp", "mcp");
            Add("a2a", "a2a");
        }
        if (documentationUrl != null) items.Add(new(PageUrl(documentationUrl, absolute), "service-doc", "text/html"));
        if (page?.MarkdownUrl != null) items.Add(new(PageUrl(page.MarkdownUrl, absolute), "alternate", "text/markdown"));
        return items;
    }

    /// <summary>Escaped head links. No script registration occurs.</summary>
    public string HeadTags(bool absolute = false, string? markdownUrl = null, DiscoveryPage? page = null) =>
        string.Join("\n", DiscoveryLinks(absolute, markdownUrl, page: page, head: true).Select(l =>
            $"<link rel=\"{l.Rel}\"" + (l.Type == "" ? "" : $" type=\"{l.Type}\"") +
            (l.Title == "" ? "" : $" title=\"{EscapeHtml(l.Title)}\"") + $" href=\"{EscapeHtml(l.Href)}\">"));

    /// <summary>Serialize the HTTP Link header.</summary>
    public string LinkHeader(bool absolute = false, string? markdownUrl = null, DiscoveryPage? page = null) =>
        MergeLinkHeader(null, DiscoveryLinks(absolute, markdownUrl, page: page));

    /// <summary>Merge links and Vary on an ASP.NET response. Preserve existing metadata.</summary>
    public void DiscoveryHeaders(IHeaderDictionary headers, bool absolute = false, DiscoveryPage? page = null)
    {
        var entries = DiscoveryLinks(absolute, page: page);
        if (entries.Count > 0 || headers.Link.Count > 0)
            headers.Link = MergeLinkHeader(headers.Link.ToString(), entries);
        var vary = MergeVary(headers.Vary.ToString(), entries.Any(x => x is { Rel: "alternate", Type: "text/markdown" }) ? "Accept" : "");
        if (vary.Length > 0) headers.Vary = vary;
    }

    /// <summary>HTML notice that can be placed in a footer or another host-selected location.</summary>
    public string AgentNotice(bool absolute = false, DiscoveryPage? page = null, string? heading = null,
        string? className = null, string? siteName = null)
    {
        var links = DiscoveryTargets(absolute, page);
        heading ??= "For AI agents";
        var lines = new List<string> { "<aside class=\"" + EscapeHtml(className ?? "agentgate-notice") + "\">" };
        if (heading.Length > 0) lines.Add("<p><strong>" + EscapeHtml(heading) + ":</strong> " +
            EscapeHtml(siteName ?? options.Name) + " publishes machine-readable descriptions of its public tools.</p>");
        var rows = new List<string>();
        foreach (var (key, label) in new[] { ("agents","Agent guide"), ("agentsMarkdown","Agent guide (Markdown)"),
            ("llmsTxt","llms.txt"), ("aiCatalog","AI Catalog") })
            if (links.TryGetValue(key, out var href)) rows.Add($"<li><a href=\"{EscapeHtml(href)}\">{label}</a></li>");
        if (rows.Count != 0) lines.AddRange(["<ul>", .. rows, "</ul>"]);
        lines.Add("</aside>");
        return string.Join("\n", lines);
    }

    /// <summary>Simple catalog tag for hosts that supply their own discovery HTML.</summary>
    public string CatalogLinkTag() => $"<link rel=\"ai-catalog\" href=\"{Path(CatalogPath)}\">";

    /// <summary>Copy the existing headers. Optionally use an exact host tokenizer.</summary>
    public static IHeaderDictionary MarkdownHeaders(string text, IHeaderDictionary? input = null, Func<string, long>? count = null)
    {
        var output = new HeaderDictionary();
        if (input != null) foreach (var pair in input) output[pair.Key] = pair.Value;
        IHeaderDictionary headers = output;
        headers.ContentType = "text/markdown; charset=utf-8";
        headers.Vary = MergeVary(headers.Vary.ToString(), "Accept");
        if (count != null) SetMarkdownCount(headers, text, count);
        return headers;
    }

    private static void SetMarkdownCount(IHeaderDictionary headers, string text, Func<string, long> count)
    {
        var n = count(text);
        if (n is < 0 or > 9007199254740991) throw new ArgumentException("Invalid Markdown token count.");
        headers["X-Markdown-Tokens"] = n.ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    /// <summary>Return false to continue with the host's HTML response. HEAD returns only the negotiated headers.</summary>
    public static async Task<bool> NegotiateMarkdownAsync(HttpContext c, Func<HttpRequest, ValueTask<string?>> render,
        Func<string, long>? count = null)
    {
        if (c.Request.Method is not ("GET" or "HEAD") || !PrefersMarkdown(c.Request.Headers.Accept.ToString())) return false;
        var body = await render(c.Request);
        if (body == null) return false;
        foreach (var pair in MarkdownHeaders(body, c.Response.Headers, count)) c.Response.Headers[pair.Key] = pair.Value;
        if (c.Request.Method == "GET") await c.Response.WriteAsync(body, c.RequestAborted);
        return true;
    }
}

using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private const string CardType = "application/mcp-server-card+json", AgentType = "application/a2a-agent-card+json";
    private static readonly Regex Denial = new(@"^(?:40[134]|5\d\d|access denied|forbidden|not found|internal server error)\b",
        RegexOptions.NonBacktracking | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex HtmlStart = new(@"^(?:<!doctype\s+html|<(?:html|head|title|body|form)\b)",
        RegexOptions.NonBacktracking | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex EntryMedia = new(@"\A[a-z0-9+!#$&^_.-]+/[a-z0-9+!#$&^_.-]+\z", RegexOptions.NonBacktracking);

    private static bool ValidDocument(Page p, string label, Markup? markup = null)
    {
        if (p.Status != 200 || string.IsNullOrWhiteSpace(p.Body)) return false;
        if (label == "guides.agents")
        {
            if (p.Media != "text/html") return false;
            var text = markup?.Body.Trim() ?? "";
            return text.Length > 0 && !Denial.IsMatch(text);
        }
        if (label is "llms-txt" or "guides.agents-md")
        {
            var body = HtmlComments.Replace(p.Body, " ").Trim();
            return p.Media == "text/markdown" && body.Length > 0 && !HtmlStart.IsMatch(body);
        }
        var doc = p.Document();
        return label switch
        {
            "ai-catalog" => p.Media == "application/ai-catalog+json" && doc?["entries"] is JsonArray { Count: > 0 },
            "mcp.tool-card" => p.Media == CardType && doc?["tools"] is JsonArray,
            "a2a.agent-card" => p.Media == AgentType && Nonblank(doc?["name"]) && doc?["skills"] is JsonArray,
            "mcp.connection-card" => p.Media == CardType && (doc?["transport"] is JsonObject t && Nonblank(t["url"]) ||
                doc?["remotes"] is JsonArray list && list.OfType<JsonObject>().Any(remote => Nonblank(remote["url"]))),
            _ => false
        };
    }

    private static async Task InspectDocument(DoctorReport r, SiteOptions opts, Page p, string label, bool advertised,
        CancellationToken token)
    {
        if (!opts.FrontDoor || !advertised && p.Status != 200) return;
        var id = "front-door.document." + label;
        var count = r.Checks.Count(c => c.Id == id || c.Id.StartsWith(id + ".", StringComparison.Ordinal));
        if (count > 0) id += "." + (count + 1);
        var html = label == "guides.agents" && p.Status == 200 && p.Media == "text/html"
            ? await Markup.ReadAsync(p, token) : null;
        r.Add(id, Status(ValidDocument(p, label, html)), $"HTTP {p.Status}");
    }

    private static async Task<(Dictionary<string, Page>, bool)> CheckEntries(DoctorReport r, SiteOptions opts,
        Site site, Uri? catalog, JsonObject? data, Func<string, string, Task> compare, CancellationToken token)
    {
        var pages = new Dictionary<string, Page>();
        if (catalog == null || data?["entries"] is not JsonArray list) return (pages, false);
        var disabled = opts.Disable ?? [];
        var cache = new Dictionary<string, Page>();
        var advertised = false;
        foreach (var entry in list.Take(64).OfType<JsonObject>())
        {
            var media = Text(entry["type"])?.Split(';', 2)[0].Trim().ToLowerInvariant();
            if (Text(entry["url"]) is not { Length: > 0 } link || string.IsNullOrEmpty(media)) continue;
            if (media.Length > 128 || !EntryMedia.IsMatch(media)) { r.Add("catalog.entry.invalid", "fail"); continue; }
            var key = "catalog.entry." + Regex.Replace(media, "[^a-z0-9+.-]+", "-");
            if (Resolve(catalog, link) is not Uri address) { r.Add(key, "fail", "Invalid catalog URL"); continue; }
            var path = address.AbsolutePath;
            if (path == Ucp) { advertised |= Same(site.Base, address); continue; }
            bool Ends(string suffix) => path.EndsWith(suffix, StringComparison.Ordinal);
            if (disabled.Contains("mcp") && (media == CardType || Ends("/mcp") || Ends(Alias) || Ends(CardPath)) ||
                disabled.Contains("a2a") && (media == AgentType || Ends("/agent-card.json") || Ends("/agent.json")) ||
                disabled.Contains("llmsTxt") && Ends("/llms.txt") ||
                disabled.Contains("guides") && (Ends("/agents") || Ends("/agents.md"))) continue;
            var target = address.AbsoluteUri;
            if (!cache.TryGetValue(target, out var page))
                cache[target] = page = await site.Get(target, token, accept: "*/*");
            r.Add(key, Status(page.Status == 200 && page.Media == media), $"HTTP {page.Status}");
            if (media == CardType)
            {
                pages[link] = page;
                await InspectDocument(r, opts, page, "mcp.connection-card", true, token);
                await compare(target, "mcp.connection-card");
            }
            else if (media == AgentType && address != new Uri(site.Base, "/.well-known/agent-card.json"))
            {
                await InspectDocument(r, opts, page, "a2a.agent-card", true, token);
                await compare(target, "a2a.agent-card");
            }
        }
        if (list.Count > 64) r.Add("catalog.limit", "warn", "Checked only the first 64 catalog entries");
        return (pages, advertised);
    }
}

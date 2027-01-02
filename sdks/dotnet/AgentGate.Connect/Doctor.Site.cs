using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private const string Catalog = "/.well-known/ai-catalog.json", Alias = "/.well-known/mcp/server-card.json",
        CardPath = "/.well-known/mcp-server-card.json", Ucp = "/.well-known/ucp";

    private static readonly Regex HtmlComments = new(@"<!--.*?(?:-->|\z)", RegexOptions.Singleline | RegexOptions.NonBacktracking);

    private static (string? Url, JsonNode? Versions) Remote(JsonObject? card, Uri root, string? preferred)
    {
        if (card == null) return default;
        var target = Resolve(root, preferred);
        Uri? fallback = null;
        JsonNode? fallbackVersions = null;
        IEnumerable<JsonNode?> entries = card["remotes"] is JsonArray { Count: > 0 } remotes
            ? remotes : new[] { card["transport"] };
        foreach (var item in entries.OfType<JsonObject>())
        {
            if (!Optional(item, "type", "streamable-http") || Resolve(root, Text(item["url"])) is not Uri address)
                continue;
            var source = item.ContainsKey("supportedProtocolVersions") ? item : card;
            var versions = source.TryGetPropertyValue("supportedProtocolVersions", out var value)
                ? value ?? JsonValue.Create(false) : null;
            if (address == target) return (address.AbsoluteUri, versions);
            if (fallback == null || (!Same(root, fallback) && Same(root, address)))
                (fallback, fallbackVersions) = (address, versions);
        }
        return (fallback?.AbsoluteUri, fallbackVersions);
    }

    private static IEnumerable<JsonObject> CatalogCards(JsonObject? catalog) =>
        (catalog?["entries"] as JsonArray)?.Take(64).OfType<JsonObject>().Where(e =>
            string.Equals(Text(e["type"])?.Split(';', 2)[0].Trim(),
                "application/mcp-server-card+json", StringComparison.OrdinalIgnoreCase)).Take(8) ?? [];

    private static string View(string text, Uri? endpoint, bool linked = false, bool markdown = false)
    {
        if (string.IsNullOrEmpty(text)) return "unavailable";
        if (endpoint == null) return "none";
        if (markdown)
        {
            text = HtmlComments.Replace(text, " ");
            // A plain text reader sees the label but may discard the destination.
            void Mark(string raw)
            {
                var target = raw.Trim().Split((char[]?)null, 2)[0].Trim('<', '>');
                linked |= target == endpoint.AbsoluteUri || target == endpoint.PathAndQuery;
            }
            text = Regex.Replace(text, @"^ {0,3}\[[^\[\]\r\n]+\]:[ \t]*([^\r\n]*)",
                m => { Mark(m.Groups[1].Value); return " "; }, RegexOptions.Multiline | RegexOptions.NonBacktracking);
            text = Regex.Replace(text, @"!?\[([^\[\]\r\n]*)\]\(([^()\r\n]*)\)",
                m => { Mark(m.Groups[2].Value); return " " + m.Groups[1].Value + " "; }, RegexOptions.NonBacktracking);
        }
        bool relative = false;
        foreach (Match token in Regex.Matches(text, @"[^\s""'`*()<>{}\[\]]+", RegexOptions.NonBacktracking))
        {
            string bare = token.Value.TrimEnd('.', ',', ';', '!');
            if (token.Value == endpoint.AbsoluteUri || bare == endpoint.AbsoluteUri) return "url";
            relative |= endpoint.PathAndQuery.Length > 1 && (token.Value == endpoint.PathAndQuery || bare == endpoint.PathAndQuery);
        }
        return relative ? "path" : linked ? "link" : "none";
    }

    // Only schema keywords denote sets. Preserve tuple order, literal JSON
    // arrays and property names that happen to look like schema keywords.
    private static string ContractContext(string context, string key) => (context, key) switch
    {
        ("map", _) => "schema",
        ("dependentRequired", _) => "values",
        ("schema", "properties" or "patternProperties" or "$defs" or "definitions" or "dependentSchemas") => "map",
        ("schema", "dependentRequired") => key,
        ("schema", "allOf" or "anyOf" or "oneOf") => "schemas",
        ("schema", "type" or "required" or "enum") => "values",
        ("schema", "additionalProperties" or "unevaluatedProperties" or "propertyNames" or "items" or "prefixItems"
            or "additionalItems" or "unevaluatedItems" or "contains" or "not" or "if" or "then" or "else" or "contentSchema") => "schema",
        _ => "data"
    };

    private static JsonNode? ContractValue(JsonNode? value, string context)
    {
        if (value is JsonObject obj)
        {
            var result = new JsonObject();
            foreach (var (key, item) in obj.OrderBy(pair => pair.Key, StringComparer.Ordinal))
                result[key] = ContractValue(item, ContractContext(context, key));
            return result;
        }
        if (value is JsonArray array)
        {
            var child = context is "schema" or "schemas" ? "schema" : "data";
            var items = array.Select(item => ContractValue(item, child));
            if (context is "values" or "schemas")
                items = items.OrderBy(item => item?.ToJsonString() ?? "null", StringComparer.Ordinal);
            return new JsonArray(items.ToArray());
        }
        if (value is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<decimal>(out var d))
        {
            var number = JsonNode.Parse(d.ToString("G29", System.Globalization.CultureInfo.InvariantCulture));
            if (JsonNode.DeepEquals(number, v)) return number;
        }
        return value?.DeepClone();
    }

    private static bool ToolMatch(JsonObject? card, Dictionary<string, JsonObject> tools)
    {
        if (card?["tools"] is not JsonArray entries || entries.Count != tools.Count) return false;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in entries)
        {
            if (entry is not JsonObject t || Text(t["name"]) is not string n || !seen.Add(n)
                || !tools.TryGetValue(n, out var live)) return false;
            foreach (var key in new[] { "inputSchema", "outputSchema", "annotations" })
            {
                if (t.ContainsKey(key) != live.ContainsKey(key)) return false;
                if (JsonNode.DeepEquals(t[key], live[key])) continue;
                if (key == "annotations" || !JsonNode.DeepEquals(ContractValue(t[key], "schema"), ContractValue(live[key], "schema")))
                    return false;
            }
        }
        return true;
    }

    private static bool VariesByAccept(Page p) => p.Header("Vary").Split(',')
        .Any(v => v.Trim() == "*" || v.Trim().Equals("accept", StringComparison.OrdinalIgnoreCase));

    private static bool MatchDiscoveryLinks(Uri site, Page home, Page head, Markup doc, string[] disabled)
    {
        if (home.Media != "text/html" || head.Status != 200 || head.Media != "text/html"
            || !VariesByAccept(home) || !VariesByAccept(head)) return false;
        static string? Area(string rel) => rel switch
        {
            "ai-catalog" => "aiCatalog",
            "llms-txt" => "llmsTxt",
            "service-doc" => "guides",
            "mcp" => "mcp",
            "a2a" => "a2a",
            _ => null
        };
        HashSet<(string Rel, string Media, string Url)> Records(IEnumerable<Link> links, string source)
        {
            HashSet<(string, string, string)> values = [];
            foreach (var entry in links)
            {
                if (entry.Source != source ||
                    (entry.Rel == "alternate" ? entry.Media != "text/markdown"
                        : Area(entry.Rel) is not string area || disabled.Contains(area))) continue;
                if (Resolve(site, entry.Href) is Uri url) values.Add((entry.Rel, entry.Media, url.AbsoluteUri));
            }
            return values;
        }
        var initial = Records(doc.Links, "head-metadata");
        if (initial.Count(e => e.Rel == "alternate") != 1 ||
            !initial.SetEquals(Records(doc.Links, "http-header")) ||
            !initial.SetEquals(Records(Markup.FromHeader(head), "http-header"))) return false;
        foreach (var (rel, path, type) in new[] {
            ("ai-catalog", Catalog, "application/ai-catalog+json"), ("llms-txt", "/llms.txt", "text/markdown"),
            ("service-doc", "/agents", "text/html"), ("service-doc", "/agents.md", "text/markdown"), ("mcp", "/mcp", "") })
        {
            if (disabled.Contains(Area(rel))) continue;
            string? href = doc.Find(rel == "service-doc" ? "-" : rel, path);
            if (href != null && (Resolve(site, href) is not Uri url || !initial.Contains((rel, type, url.AbsoluteUri)))) return false;
        }
        return true;
    }

    private static async Task<string> FrontDoor(DoctorReport r, Site site, Markup doc, SiteOptions opts,
        Page home, CancellationToken token)
    {
        var disabled = opts.Disable ?? [];
        if (opts.Storefront)
        {
            var path = doc.Find("alternate", media: "text/markdown");
            var alt = await site.Get(path, token, anonymous: true, accept: "text/markdown");
            string linked = ValidDocument(alt, "guides.agents-md") ? alt.Body : "";
            doc.Storefront(r, linked, path != null && string.IsNullOrWhiteSpace(linked));
        }
        if (!opts.FrontDoor) return "";
        var md = await site.Get(site.Base.AbsoluteUri, token, accept: "text/markdown");
        var head = await site.Get(site.Base.AbsoluteUri, token, accept: "text/html", head: true);
        string text = ValidDocument(md, "guides.agents-md") ? md.Body : "";
        r.Add("front-door.links", Status(MatchDiscoveryLinks(site.Base, home, head, doc, disabled)));
        var mdHead = await site.Get(site.Base.AbsoluteUri, token, accept: "text/markdown", head: true);
        bool valid = text.Length > 0 && mdHead.Status == 200 && mdHead.Media == "text/markdown" &&
            VariesByAccept(md) && VariesByAccept(mdHead);
        r.Add("front-door.markdown", Status(valid));
        if (!valid) return text;
        var count = md.Header("X-Markdown-Tokens");
        var other = mdHead.Header("X-Markdown-Tokens");
        r.Add("front-door.tokens", (md.Headers?.Contains("X-Markdown-Tokens") != true &&
            mdHead.Headers?.Contains("X-Markdown-Tokens") != true) ? "warn" :
            Status(count == other && Regex.IsMatch(count, @"\A[1-9][0-9]{0,15}\z") &&
                long.TryParse(count, out var value) && value <= 9_007_199_254_740_991L));
        return text;
    }

    private static bool HasRemote(JsonObject? card, Uri? target, Uri? source = null) =>
        target != null && card?["remotes"] is JsonArray remotes &&
        remotes.OfType<JsonObject>().Any(m => Text(m["type"]) == "streamable-http" &&
            Resolve(source, Text(m["url"])) == target);

    private static async Task Domain(DoctorReport r, Site site, Page alias, bool enabled, CancellationToken token)
    {
        bool matched = false, fallback = HasRemote(alias.Document(), site.Endpoint, alias.Final);
        var rootCatalog = enabled ? await site.Get(Catalog, token, anonymous: true) : null;
        if (rootCatalog?.Document()?["entries"] is JsonArray entries)
        {
            var targets = new HashSet<string>(StringComparer.Ordinal);
            foreach (var e in entries.Take(64).OfType<JsonObject>())
            {
                if (Text(e["type"]) != "application/mcp-server-card+json") continue;
                if (e.ContainsKey("data"))
                {
                    if (!e.ContainsKey("url")) matched |= HasRemote(e["data"] as JsonObject, site.Endpoint, rootCatalog.Final);
                }
                else if (Resolve(rootCatalog.Final, Text(e["url"])) is Uri path && targets.Count < 8 && targets.Add(path.AbsoluteUri))
                {
                    var page = await site.Get(path.AbsoluteUri, token, anonymous: true);
                    matched |= HasRemote(page.Document(), site.Endpoint, page.Final);
                }
            }
        }
        r.Add("domain-root.mcp", matched || fallback && !enabled ? "pass" : fallback ? "warn" : "fail");
        r.Add("domain-root.alias", alias.Status == 404 ? "skip" : Status(fallback, "warn"));
    }

    private async Task InspectSite(DoctorReport report, Site site, SiteOptions options, CancellationToken token)
    {
        var home = await site.Get(site.Base.AbsoluteUri, token, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8");
        if (home.Status == 0 || (home.Status is >= 300 and < 400 && home.Header("Location").Length != 0))
        {
            report.Incomplete = true;
            report.Add("home.reachable", "fail");
            return;
        }
        report.Add("home.reachable", "pass");
        report.Add("home.status", Status(home.Status == 200), "HTTP " + home.Status);
        var htmlPage = home.Media.Contains("html", StringComparison.Ordinal);
        report.Add("home.content-type", Status(htmlPage, "warn"));

        var doc = await Markup.ReadAsync(home, token);
        var discovery = new SiteDiscovery(report, site, options, doc);
        var (llms, guide) = await discovery.ReadGuidesAsync(token);
        var markdown = await FrontDoor(report, site, doc, options, home, token);
        var catalog = await discovery.ReadCatalogAsync(token);
        var disabled = options.Disable ?? [];
        if (disabled.Contains("mcp"))
        {
            report.Add("discovery.mcp.endpoint", "skip", "Surface disabled");
            report.Add("discovery.mcp.tool-card", "skip", "Surface disabled");
            report.Add("mcp.handshake", "skip");
            Assess(report, "disabled");
            return;
        }

        var evidence = await discovery.LocateMcpAsync(home, catalog, token);
        var outcome = await InspectConnectionAsync(report, site, options, evidence, guide, token);
        var bodyLink = doc.Links.Any(link => link.Visible && link.Source == "body-link" && link.Href == evidence.Direct);
        var html = home.Status == 200 && htmlPage ? View(doc.Body, site.Endpoint, bodyLink) : "unavailable";
        var md = options.FrontDoor ? View(markdown, site.Endpoint, markdown: true) : "skip";
        var text = disabled.Contains("llmsTxt") ? "skip" : View(llms, site.Endpoint, markdown: true);
        if (home.Status != 200) evidence.Signals.Clear();
        Assess(report, outcome, evidence.Signals, html, md, text, expected.Length > 0);
    }

    private async Task<string> InspectConnectionAsync(DoctorReport report, Site site, SiteOptions options,
        McpEvidence evidence, Page? guide, CancellationToken token)
    {
        if (site.Endpoint == null || evidence.Direct == null && evidence.Referenced && evidence.RemoteAddress == null)
        {
            report.Add("mcp.handshake", "fail", "Invalid or unavailable advertised server card or endpoint");
            return "handshake-failed";
        }
        if (evidence.Missing)
        {
            report.Add("mcp.handshake", "skip", "No MCP endpoint advertised or found");
            if (expected.Length > 0) report.Add("mcp.expected-tools", "fail");
            return "no-endpoint";
        }
        if (!options.AllowCrossOrigin && !Same(site.Base, site.Endpoint))
        {
            if (evidence.RemoteAddress != null || evidence.ToolRemote != null)
                report.Add("mcp.connection-card", "warn", "Off-origin endpoint");
            report.Add("mcp.handshake", "skip", "Off-origin endpoint");
            if (options.Registry != null) report.Add("registry.mcp", "fail", "Cannot verify an off-origin endpoint");
            if (expected.Length > 0) report.Add("mcp.expected-tools", "fail");
            return "off-origin";
        }

        var tools = await InspectMcp(report, site, false, [], token);
        var listed = report.Checks.Any(c => c.Id == "mcp.tools-list" && c.Status is "pass" or "warn");
        if (evidence.Referenced || evidence.RemoteAddress != null)
        {
            var compatible = evidence.Versions is null or JsonArray { Count: 0 } ||
                evidence.Versions is JsonArray list && list.All(Nonblank) && Contains(list, site.Protocol ?? "");
            report.Add("mcp.connection-card", Status(compatible && Resolve(site.Base, evidence.RemoteAddress) == site.Endpoint));
        }
        if (listed && guide != null)
            report.Add("guide.tools-match", Status(GuideMatches(guide, tools)));
        if (listed && (evidence.ToolCard != null || evidence.ToolCardLinked))
        {
            var aligned = evidence.ToolRemote == null || Resolve(site.Base, evidence.ToolRemote) == site.Endpoint;
            report.Add("mcp.tool-card-matches", Status(aligned && ToolMatch(evidence.ToolCard, tools)));
        }
        if (options.Registry != null) await InspectRegistryAsync(report, site, options.Registry, token);

        if (listed) return "ready";
        if (report.Checks.Any(c => c.Id == "mcp.tools-list" && c.Status == "skip")) return "no-tools";
        return site.Denied switch
        {
            401 => "unauthorized",
            403 => "forbidden",
            _ => report.Handshake != null ? "listing-failed" : "handshake-failed"
        };
    }

    private static bool GuideMatches(Page guide, Dictionary<string, JsonObject> tools)
    {
        var pattern = guide.Media.Contains("html", StringComparison.Ordinal) ? @"<li><code>([^<\s(]+)"
            : @"(?m)^[ \t]*-[ \t]+([A-Za-z0-9_.-]+)(?:[ \t]+\([^\n)]*\))?:";
        var names = Regex.Matches(guide.Body, pattern, RegexOptions.NonBacktracking);
        return names.All(m => tools.ContainsKey(m.Groups[1].Value));
    }

    private static async Task InspectRegistryAsync(DoctorReport report, Site site, string name, CancellationToken token)
    {
        var url = $"https://registry.modelcontextprotocol.io/v0.1/servers/{Uri.EscapeDataString(name)}/versions/latest";
        var listing = (await site.Get(url, token, anonymous: true, registry: true)).Document();
        var reg = listing?["server"] as JsonObject;
        var meta = (listing?["_meta"] as JsonObject)?["io.modelcontextprotocol.registry/official"] as JsonObject;
        report.Add("registry.mcp", Status(reg != null && Text(reg["name"]) == name && Nonblank(reg["version"])
            && meta != null && Text(meta["status"]) == "active" && (!meta.ContainsKey("isLatest") || Flag(meta["isLatest"]) == true)
            && HasRemote(reg, site.Endpoint)));
    }
}

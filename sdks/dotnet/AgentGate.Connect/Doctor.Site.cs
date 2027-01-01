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

    private async Task InspectSite(DoctorReport r, Site site, SiteOptions opts, CancellationToken token)
    {
        var home = await site.Get(site.Base.AbsoluteUri, token, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8");
        if (home.Status == 0 || (home.Status is >= 300 and < 400 && home.Header("Location").Length != 0)) { r.Incomplete = true; r.Add("home.reachable", "fail"); return; }
        r.Add("home.reachable", "pass");
        r.Add("home.status", Status(home.Status == 200), "HTTP " + home.Status);
        r.Add("home.content-type", Status(home.Media.Contains("html", StringComparison.Ordinal), "warn"));
        var doc = await Markup.ReadAsync(home, token);
        var disabled = opts.Disable ?? [];
        async Task Compare(string path, string label)
        {
            if (opts.Origin == null) return;
            var baseline = await site.Get(path, token, anonymous: true);
            var cors = await site.Get(path, token, anonymous: true, origin: opts.Origin);
            var allow = cors.Header("Access-Control-Allow-Origin");
            bool readable = Same(Resolve(null, opts.Origin)!, site.Base) || allow == opts.Origin || allow == "*";
            r.Add("origin." + label, Status(ValidDocument(baseline, label) && ValidDocument(cors, label) &&
                baseline.Body == cors.Body && readable));
        }
        void Discovery(string label, string? link, Page page, string? via = null)
        {
            var source = doc.Source(link) ?? (page.Status is > 0 and < 400 ? "conventional-fallback" : via);
            r.Add("discovery." + label, source == null ? "skip" : Status(source == "body-link", "warn"), source);
            if (source == null) return;
            bool ok = label switch
            {
                "mcp.endpoint" => page.Status is 200 or (>= 400 and < 500 and not 404),
                "guides.agents" => page.Status == 200 && page.Media is "text/html" or "application/xhtml+xml",
                _ => page.Status == 200
            };
            r.Add("fetch." + label, Status(ok), $"HTTP {page.Status}");
        }
        string llms = "";
        Page? guide = null;
        foreach (var (area, path, label) in new[]
        {
            ("llmsTxt", "/llms.txt", "llms-txt"), ("guides", "/agents", "guides.agents"),
            ("guides", "/agents.md", "guides.agents-md"), ("a2a", "/.well-known/agent-card.json", "a2a.agent-card")
        })
        {
            if (disabled.Contains(area))
            {
                r.Add("discovery." + label, "skip", "Surface disabled");
                continue;
            }
            var link = doc.Find(area == "llmsTxt" ? "llms-txt" : "", path);
            var p = await site.Get(link ?? path, token);
            bool valid = p.Status == 200 && !string.IsNullOrWhiteSpace(p.Body) && area switch
            {
                "a2a" => p.Document()?["skills"] is JsonArray,
                _ when path == "/agents" => p.Media is "text/html" or "application/xhtml+xml",
                _ => p.Media is "text/plain" or "text/markdown"
            };
            await InspectDocument(r, opts, p, label, link != null, token);
            Discovery(label, link, p);
            if (area == "guides" && p.Status == 200) guide = p;
            if (area == "llmsTxt" && valid) llms = p.Body;
            if (valid && path != "/agents") await Compare(link ?? path, label);
        }
        var markdown = await FrontDoor(r, site, doc, opts, home, token);
        var catalogLink = doc.Find("ai-catalog", Catalog);
        JsonObject? catalog = null;
        Uri? catalogAddress = null;
        if (disabled.Contains("aiCatalog")) r.Add("discovery.ai-catalog", "skip", "Surface disabled");
        else
        {
            var page = await site.Get(catalogLink ?? Catalog, token);
            Discovery("ai-catalog", catalogLink, page);
            catalog = page.Document();
            catalogAddress = page.Final;
            await InspectDocument(r, opts, page, "ai-catalog", catalogLink != null, token);
            if (page.Status == 200 || catalogLink != null)
            {
                await Compare(catalogLink ?? Catalog, "ai-catalog");
                r.Add("catalog.entries", Status(catalog?["entries"] is JsonArray { Count: > 0 }));
            }
        }
        var (cards, advertisedProfile) = await CheckEntries(r, opts, site, catalogAddress, catalog, Compare, token);
        if (opts.FrontDoor && !disabled.Contains("ucp") && new[] { "aiCatalog", "llmsTxt", "guides", "mcp", "a2a" }.Any(k => !disabled.Contains(k)))
        {
            var advertised = advertisedProfile || doc.Find("ucp", Ucp) != null;
            var profile = await site.Get(Ucp, token, anonymous: true, accept: "application/json");
            var (state, detail) = CheckProfile(profile, advertised, site.Base);
            r.Add("front-door.ucp", state, detail);
        }
        if (disabled.Contains("mcp"))
        {
            r.Add("discovery.mcp.endpoint", "skip", "Surface disabled");
            r.Add("discovery.mcp.tool-card", "skip", "Surface disabled");
            r.Add("mcp.handshake", "skip");
            Assess(r, "disabled");
            return;
        }
        var direct = doc.Find("mcp", "/mcp");
        string? cardUrl = null, remote = null;
        JsonNode? versions = null;
        var declared = doc.DeclaredMcp(direct) ? direct : null;
        var preferred = Resolve(site.Base, declared);
        // A local package can precede the HTTP server in a catalog.
        foreach (var entry in CatalogCards(catalog))
        {
            var card = entry["data"] as JsonObject;
            var cardBase = catalogAddress;
            if (Text(entry["url"]) is { Length: > 0 } path)
            {
                cardUrl = path;
                var document = cards.GetValueOrDefault(path);
                card = document?.Document();
                cardBase = document?.Final;
            }
            var candidate = Remote(card, cardBase ?? site.Base, declared);
            if (Resolve(site.Base, candidate.Url) is not Uri address) continue;
            var local = Same(site.Base, address);
            if (address == preferred || remote == null || (local && !Same(site.Base, new Uri(remote))))
                (remote, versions) = candidate;
            if (address == preferred || preferred == null && local) break;
        }
        var catalogRemote = Resolve(site.Base, remote);
        var aliasPage = await site.Get(Alias, token, anonymous: true);
        var alias = Remote(aliasPage.Document(), aliasPage.Final ?? site.Base, declared);
        if (remote == null && cardUrl == null) (remote, versions) = alias;
        var toolLink = doc.Find("", CardPath);
        var toolPage = await site.Get(toolLink ?? CardPath, token);
        Discovery("mcp.tool-card", toolLink, toolPage);
        await InspectDocument(r, opts, toolPage, "mcp.tool-card", toolLink != null, token);
        var toolCard = toolPage.Document();
        var toolRemote = Remote(toolCard, toolPage.Final ?? site.Base, declared ?? remote ?? direct).Url;
        // Prefer a local declaration or the catalog's transport over a plain
        // /docs/mcp link. Never let an unrelated site's link mask a local one.
        var selected = new[] { declared, catalogRemote?.AbsoluteUri, direct, remote, toolRemote }
            .Select(value => Resolve(site.Base, value)).OfType<Uri>()
            .OrderBy(value => Same(site.Base, value) ? 0 : 1).FirstOrDefault();
        if (selected?.AbsoluteUri != direct) direct = null;
        site.Endpoint = selected ?? Resolve(home.Final ?? site.Base, "mcp");
        List<string> signals = [];
        foreach (var src in new[] { "head-metadata", "http-header" })
            if (doc.Links.Any(l => l.Rel == "mcp" && l.Source == src && Resolve(site.Base, l.Href) == site.Endpoint))
                signals.Add(src);
        if (catalogRemote != null && catalogLink != null && catalogRemote == site.Endpoint) signals.Add("ai-catalog");
        else if (catalogRemote == null && toolLink != null && toolRemote != null && Resolve(site.Base, toolRemote) == site.Endpoint)
            signals.Add("server-card");
        var via = catalogRemote != null ? "ai-catalog" : remote != null || toolRemote != null
            ? doc.Source(toolLink) ?? "conventional-fallback" : null;
        bool missing = false;
        if (site.Endpoint != null && (Same(site.Base, site.Endpoint) || opts.AllowCrossOrigin))
        {
            var probe = await site.Get(site.Endpoint.AbsoluteUri, token);
            if (selected == null && probe.Status is 0 or 404 && site.Endpoint.AbsolutePath != "/mcp")
            {
                site.Endpoint = new Uri(site.Base, "/mcp");
                probe = await site.Get(site.Endpoint.AbsoluteUri, token);
            }
            if (selected == null && probe.AllowsPost && probe.Final == site.Endpoint)
                via = "conventional-fallback";
            Discovery("mcp.endpoint", direct, probe, via);
            missing = direct == null && via == null && probe.Status is 0 or >= 400;
        }
        else
            r.Add("discovery.mcp.endpoint", "skip", "Off-origin endpoint");
        if (opts.DomainRoot) await Domain(r, site, aliasPage, !disabled.Contains("aiCatalog"), token);
        var outcome = "handshake-failed";
        if (site.Endpoint == null || direct == null && cardUrl != null && remote == null)
            r.Add("mcp.handshake", "fail", "Invalid or unavailable advertised server card or endpoint");
        else if (missing)
        {
            r.Add("mcp.handshake", "skip", "No MCP endpoint advertised or found");
            outcome = "no-endpoint";
            if (expected.Length > 0) r.Add("mcp.expected-tools", "fail");
        }
        else if (!opts.AllowCrossOrigin && !Same(site.Base, site.Endpoint))
        {
            if (remote != null || toolRemote != null) r.Add("mcp.connection-card", "warn", "Off-origin endpoint");
            r.Add("mcp.handshake", "skip", "Off-origin endpoint");
            if (opts.Registry != null) r.Add("registry.mcp", "fail", "Cannot verify an off-origin endpoint");
            if (expected.Length > 0) r.Add("mcp.expected-tools", "fail");
            outcome = "off-origin";
        }
        else
        {
            var tools = await InspectMcp(r, site, false, [], token);
            bool listed = r.Checks.Any(c => c.Id == "mcp.tools-list" && c.Status is "pass" or "warn");
            bool skipped = r.Checks.Any(c => c.Id == "mcp.tools-list" && c.Status == "skip");
            outcome = listed ? "ready" : skipped ? "no-tools" : site.Denied == 401 ? "unauthorized" : site.Denied == 403 ? "forbidden"
                : r.Handshake != null ? "listing-failed" : "handshake-failed";
            if (cardUrl != null || remote != null)
                r.Add("mcp.connection-card", Status(Resolve(site.Base, remote) == site.Endpoint &&
                    (versions is null or JsonArray { Count: 0 } || versions is JsonArray list && list.All(Nonblank)
                        && Contains(list, site.Protocol ?? ""))));
            if (listed && guide != null)
            {
                var pattern = guide.Media.Contains("html", StringComparison.Ordinal) ? @"<li><code>([^<\s(]+)"
                    : @"(?m)^[ \t]*-[ \t]+([A-Za-z0-9_.-]+)(?:[ \t]+\([^\n)]*\))?:";
                var names = Regex.Matches(guide.Body, pattern, RegexOptions.NonBacktracking);
                r.Add("guide.tools-match", Status(names.All(m => tools.ContainsKey(m.Groups[1].Value))));
            }
            if (listed && (toolCard != null || toolLink != null))
                r.Add("mcp.tool-card-matches", Status(ToolMatch(toolCard, tools) &&
                    (toolRemote == null || Resolve(site.Base, toolRemote) == site.Endpoint)));
            if (opts.Registry != null)
            {
                var url = $"https://registry.modelcontextprotocol.io/v0.1/servers/{Uri.EscapeDataString(opts.Registry)}/versions/latest";
                var listing = (await site.Get(url, token, anonymous: true, registry: true)).Document();
                var reg = listing?["server"] as JsonObject;
                var meta = (listing?["_meta"] as JsonObject)?["io.modelcontextprotocol.registry/official"] as JsonObject;
                r.Add("registry.mcp", Status(reg != null && Text(reg["name"]) == opts.Registry && Nonblank(reg["version"])
                    && meta != null && Text(meta["status"]) == "active" && (!meta.ContainsKey("isLatest") || Flag(meta["isLatest"]) == true)
                    && HasRemote(reg, site.Endpoint)));
            }
        }
        var html = View(doc.Body, site.Endpoint, doc.Links.Any(l => l.Visible && l.Source == "body-link" && l.Href == direct));
        if (home.Status != 200) signals.Clear();
        if (home.Status != 200 || !home.Media.Contains("html", StringComparison.Ordinal)) html = "unavailable";
        var md = opts.FrontDoor ? View(markdown, site.Endpoint, markdown: true) : "skip";
        Assess(r, outcome, signals, html, md,
            disabled.Contains("llmsTxt") ? "skip" : View(llms, site.Endpoint, markdown: true), expected.Length > 0);
    }
}

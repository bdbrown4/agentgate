using System.Text.Json.Nodes;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private sealed record SiteCatalog(bool Linked, JsonObject? Contents, Uri? Address, Dictionary<string, Page> Cards)
    {
        public (bool Referenced, string? Address, JsonNode? Versions) LocateServer(Uri root, string? declared)
        {
            string? remote = null;
            JsonNode? versions = null;
            var referenced = false;
            var preferred = Resolve(root, declared);
            // A local package can precede the HTTP server in a catalog.
            foreach (var entry in CatalogCards(Contents))
            {
                var card = entry["data"] as JsonObject;
                var cardBase = Address;
                if (Text(entry["url"]) is { Length: > 0 } path)
                {
                    referenced = true;
                    var document = Cards.GetValueOrDefault(path);
                    card = document?.Document();
                    cardBase = document?.Final;
                }
                var candidate = Remote(card, cardBase ?? root, declared);
                if (Resolve(root, candidate.Url) is not Uri address) continue;
                var local = Same(root, address);
                if (address == preferred || remote == null || (local && !Same(root, new Uri(remote))))
                    (remote, versions) = candidate;
                if (address == preferred || preferred == null && local) break;
            }
            return (referenced, remote, versions);
        }
    }

    private sealed record McpEvidence(List<string> Signals, string? Direct, bool Missing, bool Referenced,
        string? RemoteAddress, JsonNode? Versions, bool ToolCardLinked, JsonObject? ToolCard, string? ToolRemote);

    // Mutable observations belong to a single run. A reusable Doctor holds no
    // selected endpoint, credentials or results from a previous site.
    private sealed class SiteDiscovery(DoctorReport report, Site site, SiteOptions options, Markup doc)
    {
        private readonly string[] disabled = options.Disable ?? [];

        private async Task CompareOriginAsync(string path, string label, CancellationToken token)
        {
            if (options.Origin == null) return;
            var baseline = await site.Get(path, token, anonymous: true);
            var cors = await site.Get(path, token, anonymous: true, origin: options.Origin);
            var allow = cors.Header("Access-Control-Allow-Origin");
            bool readable = Same(Resolve(null, options.Origin)!, site.Base) || allow == options.Origin || allow == "*";
            report.Add("origin." + label, Status(ValidDocument(baseline, label) && ValidDocument(cors, label) &&
                baseline.Body == cors.Body && readable));
        }

        private void Record(string label, string? link, Page page, string? via = null)
        {
            var source = doc.Source(link) ?? (page.Status is > 0 and < 400 ? "conventional-fallback" : via);
            report.Add("discovery." + label, source == null ? "skip" : Status(source == "body-link", "warn"), source);
            if (source == null) return;
            bool ok = label switch
            {
                "mcp.endpoint" => page.Status is 200 or (>= 400 and < 500 and not 404),
                "guides.agents" => page.Status == 200 && page.Media is "text/html" or "application/xhtml+xml",
                _ => page.Status == 200
            };
            report.Add("fetch." + label, Status(ok), $"HTTP {page.Status}");
        }

        public async Task<(string Llms, Page? Guide)> ReadGuidesAsync(CancellationToken token)
        {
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
                    report.Add("discovery." + label, "skip", "Surface disabled");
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
                await InspectDocument(report, options, p, label, link != null, token);
                Record(label, link, p);
                if (area == "guides" && p.Status == 200) guide = p;
                if (area == "llmsTxt" && valid) llms = p.Body;
                if (valid && path != "/agents") await CompareOriginAsync(link ?? path, label, token);
            }
            return (llms, guide);
        }

        public async Task<SiteCatalog> ReadCatalogAsync(CancellationToken token)
        {
            var catalogLink = doc.Find("ai-catalog", Catalog);
            JsonObject? catalog = null;
            Uri? catalogAddress = null;
            if (disabled.Contains("aiCatalog")) report.Add("discovery.ai-catalog", "skip", "Surface disabled");
            else
            {
                var page = await site.Get(catalogLink ?? Catalog, token);
                Record("ai-catalog", catalogLink, page);
                catalog = page.Document();
                catalogAddress = page.Final;
                await InspectDocument(report, options, page, "ai-catalog", catalogLink != null, token);
                if (page.Status == 200 || catalogLink != null)
                {
                    await CompareOriginAsync(catalogLink ?? Catalog, "ai-catalog", token);
                    report.Add("catalog.entries", Status(catalog?["entries"] is JsonArray { Count: > 0 }));
                }
            }
            var (cards, advertisedProfile) = await CheckEntries(report, options, site, catalogAddress, catalog,
                    (path, label) => CompareOriginAsync(path, label, token), token);
            if (options.FrontDoor && !disabled.Contains("ucp") && new[] { "aiCatalog", "llmsTxt", "guides", "mcp", "a2a" }.Any(k => !disabled.Contains(k)))
            {
                var advertised = advertisedProfile || doc.Find("ucp", Ucp) != null;
                var profile = await site.Get(Ucp, token, anonymous: true, accept: "application/json");
                var (state, detail) = CheckProfile(profile, advertised, site.Base);
                report.Add("front-door.ucp", state, detail);
            }
            return new(catalogLink != null, catalog, catalogAddress, cards);
        }

        public async Task<McpEvidence> LocateMcpAsync(Page home, SiteCatalog catalog, CancellationToken token)
        {
            var direct = doc.Find("mcp", "/mcp");
            var declared = doc.DeclaredMcp(direct) ? direct : null;
            var (referenced, remote, versions) = catalog.LocateServer(site.Base, declared);
            var catalogRemote = Resolve(site.Base, remote);
            var aliasPage = await site.Get(Alias, token, anonymous: true);
            var alias = Remote(aliasPage.Document(), aliasPage.Final ?? site.Base, declared);
            if (remote == null && !referenced) (remote, versions) = alias;
            var toolLink = doc.Find("", CardPath);
            var toolPage = await site.Get(toolLink ?? CardPath, token);
            Record("mcp.tool-card", toolLink, toolPage);
            await InspectDocument(report, options, toolPage, "mcp.tool-card", toolLink != null, token);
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
            if (catalogRemote != null && catalog.Linked && catalogRemote == site.Endpoint) signals.Add("ai-catalog");
            else if (catalogRemote == null && toolLink != null && toolRemote != null && Resolve(site.Base, toolRemote) == site.Endpoint)
                signals.Add("server-card");
            var via = catalogRemote != null ? "ai-catalog" : remote != null || toolRemote != null
                ? doc.Source(toolLink) ?? "conventional-fallback" : null;

            var missing = await ProbeAsync(selected, direct, via, token);
            if (options.DomainRoot) await Domain(report, site, aliasPage, !disabled.Contains("aiCatalog"), token);
            return new(signals, direct, missing, referenced, remote, versions, toolLink != null, toolCard, toolRemote);
        }

        private async Task<bool> ProbeAsync(Uri? selected, string? direct, string? via, CancellationToken token)
        {
            if (site.Endpoint == null || !Same(site.Base, site.Endpoint) && !options.AllowCrossOrigin)
            {
                report.Add("discovery.mcp.endpoint", "skip", "Off-origin endpoint");
                return false;
            }
            var probe = await site.Get(site.Endpoint.AbsoluteUri, token);
            if (selected == null && probe.Status is 0 or 404 && site.Endpoint.AbsolutePath != "/mcp")
            {
                site.Endpoint = new Uri(site.Base, "/mcp");
                probe = await site.Get(site.Endpoint.AbsoluteUri, token);
            }
            if (selected == null && probe.AllowsPost && probe.Final == site.Endpoint)
                via = "conventional-fallback";
            Record("mcp.endpoint", direct, probe, via);
            return direct == null && via == null && probe.Status is 0 or >= 400;
        }
    }
}

using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using AngleSharp.Dom;
using AngleSharp.Html.Parser;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private sealed record Link(string Rel, string Href, string Source, string Media = "");

    private sealed class Markup
    {
        internal List<Link> Links { get; }
        internal string Body { get; }
        private readonly List<JsonObject> products = [];
        private readonly bool broken;
        private readonly int forms, complete, automatic;

        private static IEnumerable<string> SplitLink(string value, char separator)
        {
            int start = 0;
            char close = '\0';
            for (int i = 0; i < value.Length; i++)
            {
                char ch = value[i];
                if (close == '"' && ch == '\\') { i++; continue; }
                if (close != '\0') { if (ch == close) close = '\0'; continue; }
                if (ch is '<' or '"') close = ch == '<' ? '>' : '"';
                else if (ch == separator)
                {
                    yield return value[start..i].Trim();
                    start = i + 1;
                }
            }
            if (close == '\0') yield return value[start..].Trim();
        }

        private static string Media(string? raw) => raw?.Split(';', 2)[0].Trim().ToLowerInvariant() ?? "";

        public static List<Link> FromHeader(Page page)
        {
            var links = new List<Link>();
            foreach (var field in SplitLink(page.Header("Link"), ','))
            {
                var parts = SplitLink(field, ';').ToList();
                if (parts.Count == 0 || parts[0].Length < 3 || parts[0][0] != '<' || parts[0][^1] != '>') continue;
                var parameters = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (var param in parts.Skip(1))
                {
                    var pair = param.Split('=', 2);
                    if (pair.Length == 2) parameters.TryAdd(pair[0].Trim(), pair[1].Trim().Trim('"'));
                }
                if (!parameters.TryGetValue("rel", out var relations)) continue;
                foreach (var rel in relations.ToLowerInvariant().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
                    links.Add(new(rel, parts[0][1..^1], "http-header", Media(parameters.GetValueOrDefault("type"))));
            }
            return links;
        }

        public Markup(Page page)
        {
            Links = FromHeader(page);
            var body = new StringBuilder();
            using var dom = new HtmlParser().ParseDocument(page.Body);
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var queue = new Stack<INode>();
            queue.Push(dom);
            while (queue.TryPop(out var node))
            {
                if (node is IText text) body.Append(text.Data).Append(' ');
                if (node is IElement el)
                {
                    var tag = el.LocalName;
                    if (tag == "script" && el.GetAttribute("type")?.ToLowerInvariant() == "application/ld+json")
                    {
                        try { Collect(Parse(Utf8.GetBytes(el.TextContent))); }
                        catch (System.Text.Json.JsonException) { broken = true; }
                    }
                    if (tag is "style" or "script" or "template" or "noscript" or "title" ||
                        el.HasAttribute("hidden") || el.HasAttribute("inert") ||
                        string.Equals(el.GetAttribute("aria-hidden"), "true", StringComparison.OrdinalIgnoreCase) ||
                        el.GetAttribute("style") is string css && Regex.IsMatch(css,
                            @"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b",
                            RegexOptions.IgnoreCase | RegexOptions.NonBacktracking)) continue;
                    if (tag is "link" or "a" && el.GetAttribute("href") is { Length: > 0 } href)
                    {
                        var relations = (el.GetAttribute("rel") ?? "").ToLowerInvariant().Split((char[]?)null,
                            StringSplitOptions.RemoveEmptyEntries);
                        foreach (var rel in relations.DefaultIfEmpty(""))
                            Links.Add(new(rel, href, tag == "a" ? "body-link" : "head-metadata", Media(el.GetAttribute("type"))));
                    }
                    if (tag == "form" && (el.HasAttribute("toolname") || el.HasAttribute("tooldescription")))
                    {
                        forms++;
                        if (el.HasAttribute("toolautosubmit")) automatic++;
                        bool valid = !string.IsNullOrWhiteSpace(el.GetAttribute("toolname")) && seen.Add(el.GetAttribute("toolname")!)
                            && !string.IsNullOrWhiteSpace(el.GetAttribute("tooldescription"));
                        bool submit = false, fields = false;
                        foreach (var control in el.QuerySelectorAll("button, input, select, textarea"))
                        {
                            if (control.HasAttribute("disabled")) continue;
                            var type = control.GetAttribute("type")?.ToLowerInvariant();
                            if (control.LocalName == "button" && type is null or "submit" ||
                                control.LocalName == "input" && type == "submit") submit = true;
                            else if (control.LocalName != "button" && type is not ("hidden" or "image" or "button" or "reset"))
                            {
                                fields = true;
                                valid &= !string.IsNullOrWhiteSpace(control.GetAttribute("name"))
                                    && !string.IsNullOrWhiteSpace(control.GetAttribute("toolparamdescription"));
                            }
                        }
                        if (valid && fields && submit) complete++;
                    }
                }
                for (int i = node.ChildNodes.Length - 1; i >= 0; i--) queue.Push(node.ChildNodes[i]);
            }
            Body = body.ToString();
        }

        internal string? Find(string rel, string ending = "", string media = "")
        {
            foreach (var source in new[] { "body-link", "head-metadata", "http-header" })
            foreach (var link in Links)
            {
                if (source != link.Source || media != "" && link.Media != media) continue;
                var path = link.Href.Split(['?', '#'], 2)[0].TrimEnd('/');
                if (rel != "" && link.Rel == rel || ending != "" && path.EndsWith(ending, StringComparison.Ordinal) ||
                    ending == "/.well-known/agent-card.json" && path.EndsWith("/.well-known/agent.json", StringComparison.Ordinal))
                    return link.Href;
            }
            return null;
        }

        internal string? Source(string? target) => Links
            .Where(l => l.Href == target).MinBy(l => l.Source switch
            {
                "body-link" => 0, "head-metadata" => 1, _ => 2
            })?.Source;

        private static string Term(JsonNode? v) => Regex.Replace(Text(v) ?? "", @"^https?://schema\.org/", "", RegexOptions.IgnoreCase);
        private static bool Kind(JsonNode? v, string name) =>
            v is JsonArray list ? list.Any(item => Term(item) == name) : Term(v) == name;

        private void Collect(JsonNode? v)
        {
            if (v is JsonArray array) foreach (var child in array) Collect(child);
            if (v is not JsonObject item) return;
            var type = item["@type"];
            if (Kind(type, "Product") || Kind(type, "MenuItem"))
                products.Add(item);
            foreach (var pair in item) Collect(pair.Value);
        }

        private static bool Offer(JsonNode? item)
        {
            if (item is JsonArray array) return array.Count > 0 && array.All(Offer);
            if (item is not JsonObject o || !Kind(o["@type"], "Offer")) return false;
            var price = Number(o["price"]);
            if (price == null && Regex.IsMatch(Text(o["price"]) ?? "", @"\A[0-9]+(\.[0-9]+)?\z") &&
                double.TryParse(Text(o["price"]), NumberStyles.Float, CultureInfo.InvariantCulture, out var n))
                price = n;
            return price is >= 0 && double.IsFinite(price.Value) && Regex.IsMatch(Text(o["priceCurrency"]) ?? "", @"\A[A-Z]{3}\z")
                && Term(o["availability"]) is "InStock" or "OutOfStock" or "BackOrder" or "Discontinued"
                    or "InStoreOnly" or "LimitedAvailability" or "OnlineOnly" or "PreOrder" or "PreSale" or "SoldOut" or "Reserved";
        }

        public void Storefront(DoctorReport report, string markdown, bool badAlternate)
        {
            var names = products.Select(p => Text(p["name"])).Where(n => !string.IsNullOrWhiteSpace(n)).Distinct(StringComparer.OrdinalIgnoreCase).Take(25).ToArray();
            string Coverage(string text) => names.Length == 0 ? "skip"
                : Status(names.All(n => text.Contains(n!, StringComparison.OrdinalIgnoreCase)), "warn");
            report.Add("storefront.catalog", broken ? "fail" :
                Status(products.Count > 0 && products.All(p => Nonblank(p["name"])), "warn"));
            report.Add("storefront.offers", products.Count == 0 ? "skip" : Status(products.All(p => Offer(p["offers"])), "warn"));
            report.Add("storefront.text", Coverage(Body));
            report.Add("storefront.markdown", badAlternate ? "fail" : Coverage(markdown));
            report.Add("storefront.checkout", Status(Regex.IsMatch(Regex.Replace(Body, @"\s+", " "), @"\b(?:before (?:you )?check ?out|check ?out (?:requires?|requirements|prerequisites)|to check out|before (?:you )?(?:place|placing) (?:an |your )?order)\b.{0,240}\b(?:cart|account|sign in|log in|stock|e-?mail|address|payment|pickup|delivery|shipping|confirm|review|minimum)\b",
                RegexOptions.IgnoreCase | RegexOptions.NonBacktracking), "warn"));
            report.Add("storefront.webmcp", Status(forms > 0 && complete == forms && automatic == 0, "warn"));
        }
    }
}

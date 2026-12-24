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

        public static List<Link> FromHeader(Page page)
        {
            var links = new List<Link>();
            foreach (var field in page.Header("Link").Split(','))
            {
                var target = Regex.Match(field, @"<([^>]+)>", RegexOptions.NonBacktracking);
                var rel = Regex.Match(field, @"\brel\s*=\s*""?([\w-]+)", RegexOptions.IgnoreCase | RegexOptions.NonBacktracking);
                if (target.Success && rel.Success)
                    links.Add(new(rel.Groups[1].Value.ToLowerInvariant(), target.Groups[1].Value, "http-header"));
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
                    if (tag is "style" or "script" or "template" or "noscript" or "title") continue;
                    if (tag is "link" or "a" && el.GetAttribute("href") is { Length: > 0 } href)
                    {
                        var relations = (el.GetAttribute("rel") ?? "").ToLowerInvariant().Split((char[]?)null,
                            StringSplitOptions.RemoveEmptyEntries);
                        foreach (var rel in relations.DefaultIfEmpty(""))
                            Links.Add(new(rel, href, tag == "a" ? "body-link" : "head-metadata", el.GetAttribute("type") ?? ""));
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

        internal string? Find(string rel, string ending = "", string media = "") =>
            Links.FirstOrDefault(l => rel != "" && l.Rel == rel && (media == "" || l.Media == media))?.Href ??
            Links.FirstOrDefault(l => ending != "" && l.Href.EndsWith(ending, StringComparison.Ordinal)
                && (media == "" || l.Media == media))?.Href;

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
            report.Add("storefront.checkout", Status(Regex.IsMatch(Body, "before checkout|to check out|before you (?:pay|check out)",
                RegexOptions.IgnoreCase | RegexOptions.NonBacktracking), "warn"));
            report.Add("storefront.webmcp", Status(forms > 0 && complete == forms && automatic == 0, "warn"));
        }
    }
}

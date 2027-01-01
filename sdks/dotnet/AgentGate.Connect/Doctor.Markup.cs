using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using AngleSharp.Dom;
using AngleSharp.Html.Parser;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private sealed record Link(string Rel, string Href, string Source, string Media = "", bool Visible = true);
    private sealed class MarkupTooComplex : Exception;

    private sealed class Markup
    {
        internal List<Link> Links { get; }
        internal string Body { get; }
        private readonly Uri address;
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
                if (!parameters.TryGetValue("rel", out var relations) ||
                    Resolve(page.Final, parts[0][1..^1]) is not Uri url) continue;
                foreach (var rel in relations.ToLowerInvariant().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
                    links.Add(new(rel, url.AbsoluteUri, "http-header", Media(parameters.GetValueOrDefault("type"))));
            }
            return links;
        }

        internal static async Task<Markup> ReadAsync(Page page, CancellationToken token)
        {
            // HTML's active formatting list is separate from the DOM tree.
            // A shallow succession of unclosed formatting runs can otherwise
            // reconstruct quadratically many elements in a small document.
            int open = 0, created = 0, tags = 0;
            var formatting = new Dictionary<string, int>(StringComparer.Ordinal);
            var parser = new HtmlParser(new HtmlParserOptions
            {
                MaximumDepth = 256,
                OnToken = (current, _) =>
                {
                    token.ThrowIfCancellationRequested();
                    if (current.Type is not (HtmlTokenType.StartTag or HtmlTokenType.EndTag)) return;
                    if (++tags > 100_000) throw new MarkupTooComplex();
                    var name = current.Name;
                    if (name is not ("a" or "b" or "big" or "code" or "em" or "font" or "i" or "nobr"
                        or "s" or "small" or "strike" or "strong" or "tt" or "u")) return;
                    var count = formatting.GetValueOrDefault(name);
                    if (current.Type == HtmlTokenType.StartTag)
                    {
                        if (++open > 128) throw new MarkupTooComplex();
                        formatting[name] = count + 1;
                    }
                    else if (count > 0) { formatting[name] = count - 1; open--; }
                },
                OnCreated = (_, _) =>
                {
                    token.ThrowIfCancellationRequested();
                    if (++created > 65_536) throw new MarkupTooComplex();
                }
            });
            using var dom = await parser.ParseDocumentAsync(page.Body, token);
            token.ThrowIfCancellationRequested();
            return new Markup(page, dom, token);
        }

        private Markup(Page page, INode dom, CancellationToken token)
        {
            address = page.Final ?? throw new InvalidDataException();
            Links = FromHeader(page);
            var body = new StringBuilder();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var queue = new Stack<(INode Node, bool Hidden)>();
            queue.Push((dom, false));
            while (queue.TryPop(out var next))
            {
                token.ThrowIfCancellationRequested();
                var (node, hidden) = next;
                if (!hidden && node is IText text) body.Append(text.Data).Append(' ');
                if (node is IElement el)
                {
                    var tag = el.LocalName;
                    if (tag == "script" && Media(el.GetAttribute("type")) == "application/ld+json")
                    {
                        try { Collect(Parse(Utf8.GetBytes(el.TextContent))); }
                        catch (System.Text.Json.JsonException) { broken = true; }
                    }
                    if (tag is "style" or "script" or "template" or "title") continue;
                    hidden |= tag == "noscript" || el.HasAttribute("hidden") || el.HasAttribute("inert") ||
                        string.Equals(el.GetAttribute("aria-hidden"), "true", StringComparison.OrdinalIgnoreCase) ||
                        el.GetAttribute("style") is string css && Regex.IsMatch(css,
                            @"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b",
                            RegexOptions.IgnoreCase | RegexOptions.NonBacktracking);
                    if (tag is "link" or "a" && Resolve(address, el.GetAttribute("href")) is Uri href)
                    {
                        var relations = (el.GetAttribute("rel") ?? "").ToLowerInvariant().Split((char[]?)null,
                            StringSplitOptions.RemoveEmptyEntries);
                        foreach (var rel in relations.DefaultIfEmpty(""))
                            Links.Add(new(rel, href.AbsoluteUri, tag == "a" ? "body-link" : "head-metadata",
                                Media(el.GetAttribute("type")), !hidden));
                    }
                    if (!hidden && tag == "form" && (el.HasAttribute("toolname") || el.HasAttribute("tooldescription")))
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
                for (int i = node.ChildNodes.Length - 1; i >= 0; i--) queue.Push((node.ChildNodes[i], hidden));
            }
            Body = body.ToString();
        }

        internal string? Find(string rel, string ending = "", string media = "")
        {
            var nearby = new Uri(address, "mcp").AbsolutePath;
            (int Origin, int Intent, int Position)? winner = null;
            string? target = null;
            foreach (var link in Links)
            {
                if (media != "" && link.Media != media) continue;
                var location = new Uri(link.Href);
                var path = location.AbsolutePath.TrimEnd('/');
                bool declared = rel != "" && link.Rel == rel;
                if (!declared && !(ending != "" && path.EndsWith(ending, StringComparison.Ordinal)) &&
                    !(ending == "/.well-known/agent-card.json" && path.EndsWith("/.well-known/agent.json", StringComparison.Ordinal)))
                    continue;
                var intent = rel != "mcp" || declared ? 0 : path == "/mcp" || path == nearby ? 1 : 2;
                var rank = (Same(address, location) ? 0 : 1, intent,
                    link.Source switch { "body-link" => 0, "head-metadata" => 1, _ => 2 });
                if (winner != null && rank.CompareTo(winner.Value) >= 0) continue;
                winner = rank;
                target = link.Href;
            }
            return target;
        }

        internal bool DeclaredMcp(string? url) => Links.Any(l => l.Href == url && l.Rel == "mcp");

        internal string? Source(string? target) => Links
            .Where(l => l.Href == target).MinBy(l => l.Source switch
            {
                "body-link" => 0,
                "head-metadata" => 1,
                _ => 2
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

        private static string Words(string text)
        {
            // Punctuation is significant. Separating it still permits line
            // wrapping and surrounding punctuation without substring matches.
            var spaced = Regex.Replace(text.ToLowerInvariant(), @"([^\p{L}\p{M}\p{N}\s])", " $1 ",
                RegexOptions.NonBacktracking);
            return " " + Regex.Replace(spaced, @"\s+", " ", RegexOptions.NonBacktracking).Trim() + " ";
        }

        public void Storefront(DoctorReport report, string markdown, bool badAlternate)
        {
            var names = products.Select(p => Text(p["name"])).Where(n => !string.IsNullOrWhiteSpace(n)).Distinct(StringComparer.OrdinalIgnoreCase).Take(25).ToArray();
            string Coverage(string text)
            {
                if (names.Length == 0) return "skip";
                var body = Words(text);
                return Status(names.All(n => body.Contains(Words(n!), StringComparison.Ordinal)), "warn");
            }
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

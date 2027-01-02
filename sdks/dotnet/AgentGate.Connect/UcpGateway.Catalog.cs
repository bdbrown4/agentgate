using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

public sealed partial class UcpGateway
{
    private const int CatalogLimit = 4 << 20;
    private static void Check(bool condition)
    {
        if (!condition) throw new InvalidDataException("Invalid public merchant response");
    }
    private static string Label(JsonNode? value, int max = 256)
    {
        var text = Str(value);
        Check(!string.IsNullOrWhiteSpace(text) && text.Length <= max);
        return text!;
    }
    private static long Amount(JsonNode? n)
    {
        Check(n?.GetValueKind() == JsonValueKind.Number);
        var number = double.Parse(n!.ToJsonString(), CultureInfo.InvariantCulture);
        Check(double.IsFinite(number) && Math.Truncate(number) == number && Math.Abs(number) < 9007199254740992);
        return (long)number;
    }
    private static void ValidateSnapshot(JsonArray products)
    {
        HashSet<string> ids = [];
        void Identify(JsonNode? value) { var id = Label(value); Check(id == id.Trim() && ids.Add(id)); }
        foreach (var product in products)
        {
            var p = product!.AsObject(); Identify(p["id"]); Label(p["title"], 1024);
            if (p.ContainsKey("description")) Label(p["description"], 16384);
            foreach (var key in new[] { "image", "url" }) if (p.ContainsKey(key))
            {
                Label(p[key], 8192); Check(Doctor.ProfileUrl(p[key]));
            }
            if (p.ContainsKey("categories"))
            {
                var cats = p["categories"]!.AsArray(); Check(cats.Count <= 50);
                foreach (var cat in cats) Label(cat);
            }
            var vs = p["variants"]!.AsArray(); Check(vs.Count is > 0 and <= 250);
            HashSet<string> axes = [];
            foreach (var row in vs)
            {
                var v = row!.AsObject();
                Identify(v["id"]); Label(v["title"], 1024);
                Check(Amount(v["amount"]) >= 0 && v["available"]?.GetValueKind() is JsonValueKind.True or JsonValueKind.False);
                Check(Regex.IsMatch(Str(v["currency"]) ?? "", @"\A[A-Z]{3}\z") && Str(v["currency"]) == Str(vs[0]!["currency"]));
                if (!v.ContainsKey("options")) continue;
                var fields = v["options"]!.AsArray(); Check(fields.Count <= 16);
                HashSet<string> names = [];
                foreach (var f in fields)
                {
                    var name = Label(f!["name"]); Label(f["label"]);
                    Check(names.Add(name)); axes.Add(name); Check(axes.Count <= 16);
                }
            }
        }
    }
    private static IEnumerable<JsonObject> Choices(JsonObject v) =>
        (v["options"] as JsonArray)?.OfType<JsonObject>() ?? [];
    private static bool Fits(JsonObject v, IEnumerable<JsonObject> selected, string? skip = null) =>
        selected.All(s => Str(s["name"]) == skip || Choices(v).Any(o => Str(o["name"]) == Str(s["name"]) && Str(o["label"]) == Str(s["label"])));
    private static JsonArray Axes(List<JsonObject> variants, List<JsonObject>? selected)
    {
        JsonArray result = [];
        foreach (var group in variants.SelectMany(Choices).GroupBy(o => Str(o["name"])!))
        {
            Dictionary<string, bool> stock = [];
            if (selected != null)
                foreach (var v in variants.Where(v => Fits(v, selected, group.Key)))
                    foreach (var o in Choices(v).Where(o => Str(o["name"]) == group.Key))
                    {
                        var label = Str(o["label"])!;
                        stock[label] = stock.GetValueOrDefault(label) || (bool)v["available"]!;
                    }
            JsonArray entries = [];
            foreach (var label in group.Select(o => Str(o["label"])!).Distinct())
            {
                var value = new JsonObject { ["label"] = label };
                if (selected != null)
                {
                    value["exists"] = stock.TryGetValue(label, out var available); value["available"] = available;
                }
                entries.Add(value);
            }
            result.Add(new JsonObject { ["name"] = group.Key, ["values"] = entries });
        }
        return result;
    }
    private static JsonArray Labels(IEnumerable<JsonObject> fields) => new(fields.Select(o => (JsonNode)new JsonObject
    {
        ["name"] = Str(o["name"]),
        ["label"] = Str(o["label"])
    }).ToArray());
    private static (JsonObject, int) Project(JsonObject p, List<JsonObject> variants, List<JsonObject>? selected = null, HashSet<string>? ids = null)
    {
        var all = p["variants"]!.AsArray().OfType<JsonObject>().ToList();
        var amounts = all.Select(v => Amount(v["amount"])).ToArray();
        JsonObject Money(long n) => new() { ["amount"] = n, ["currency"] = Str(all[0]["currency"]) };
        JsonObject Desc(JsonObject item) => new() { ["plain"] = Str(p["description"]) ?? Str(item["title"]) };
        JsonArray rows = [];
        var result = new JsonObject
        {
            ["id"] = Str(p["id"]),
            ["title"] = Str(p["title"]),
            ["description"] = Desc(p),
            ["price_range"] = new JsonObject { ["min"] = Money(amounts.Min()), ["max"] = Money(amounts.Max()) },
            ["variants"] = rows
        };
        if (Str(p["url"]) is string url) result["url"] = url;
        if (Str(p["image"]) is string image) result["media"] = new JsonArray(new JsonObject
        {
            ["type"] = "image",
            ["url"] = image,
            ["alt_text"] = Str(p["title"])
        });
        if (p["categories"] is JsonArray { Count: > 0 } cats)
            result["categories"] = new JsonArray(cats.Select(c => (JsonNode)new JsonObject { ["value"] = Str(c) }).ToArray());
        var axes = Axes(all, selected);
        if (axes.Count > 0) result["options"] = axes;
        if (selected != null) result["selected"] = Labels(selected);
        static int Bytes(JsonNode node) => Encoding.UTF8.GetByteCount(TextJson(node));
        var size = Bytes(result); Check(size <= CatalogLimit);
        foreach (var v in variants)
        {
            var row = new JsonObject
            {
                ["id"] = Str(v["id"]),
                ["title"] = Str(v["title"]),
                ["description"] = Desc(v),
                ["price"] = Money(Amount(v["amount"])),
                ["availability"] = new JsonObject { ["available"] = (bool)v["available"]! }
            };
            if (Choices(v).Any()) row["options"] = Labels(Choices(v));
            if (ids != null)
            {
                JsonArray inputs = [];
                if (rows.Count == 0 && ids.Contains(Str(p["id"])!)) inputs.Add(new JsonObject { ["id"] = Str(p["id"]), ["match"] = "featured" });
                if (ids.Contains(Str(v["id"])!)) inputs.Add(new JsonObject { ["id"] = Str(v["id"]), ["match"] = "exact" });
                row["inputs"] = inputs;
            }
            size += Bytes(row) + (rows.Count > 0 ? 1 : 0); Check(size <= CatalogLimit); rows.Add(row);
        }
        return (result, size);
    }
    private static JsonObject Detail(JsonObject p, List<JsonObject> items, JsonObject input)
    {
        var exact = items.FirstOrDefault(v => Str(v["id"]) == Str(input["id"]));
        List<JsonObject> selected;
        List<JsonObject> matches;
        if (exact != null)
        {
            selected = Choices(exact).ToList();
            matches = [exact, .. items.Where(v => v != exact && Fits(v, selected))];
        }
        else
        {
            selected = (input["selected"] as JsonArray)?.OfType<JsonObject>().ToList() ?? Choices(items[0]).ToList();
            var order = ((input["preferences"] as JsonArray)?.Select(Str) ?? []).Concat(selected.Select(o => Str(o["name"]))).Distinct().Reverse().ToArray();
            matches = items.Where(v => Fits(v, selected)).ToList();
            foreach (var key in order)
            {
                if (matches.Count > 0) break;
                selected.RemoveAll(o => Str(o["name"]) == key);
                matches = items.Where(v => Fits(v, selected)).ToList();
            }
        }
        return new JsonObject { ["product"] = Project(p, matches, selected).Item1 };
    }

    private async ValueTask<JsonObject> CatalogAsync(Operation op, JsonObject data, CancellationToken token)
    {
        static UcpError Invalid(string msg) => new(400, "invalid_request", msg);
        var lookup = op.Name == "lookup_catalog";
        if (lookup && data["ids"] is JsonArray { Count: > 50 }) throw new UcpError(400, "request_too_large", "Provide at most 50 identifiers.");
        if (GatewaySchema.Validate(op.Schema!, data) is string issue)
            throw Invalid(issue.EndsWith(": not allowed", StringComparison.Ordinal) ? "Unexpected catalog field." :
                issue.Replace(": anyOf", ": must match at least one schema in anyOf").Replace(": pattern mismatch", ": does not match pattern"));
        var filters = data["filters"] as JsonObject; var price = filters?["price"] as JsonObject;
        var min = price?["min"] is { } floor ? Amount(floor) : 0;
        var max = price?["max"] is { } ceiling ? Amount(ceiling) : long.MaxValue;
        if (min > max) throw Invalid("Minimum price exceeds maximum price.");
        if (data["selected"] is JsonArray fields && fields.Select(x => Str(x!["name"])).Distinct().Count() != fields.Count)
            throw Invalid("Select each option name at most once.");
        var rows = await catalog!(Str(data["query"])?.Trim(), token);
        token.ThrowIfCancellationRequested();
        ValidateSnapshot(rows);
        var categories = (filters?["categories"] as JsonArray)?.Select(Str).ToHashSet();
        var ids = (data["ids"] as JsonArray)?.Select(x => Str(x)!).ToHashSet();
        var currency = price == null ? null : Str(data["context"]?["currency"]);
        if (currency != null && rows.Count > 0 && !rows.Any(p => Str(p!["variants"]![0]!["currency"]) == currency))
            throw Invalid("Price filters require the catalog currency.");
        var cursor = Str(data["pagination"]?["cursor"]);
        long offset = cursor == null ? 0 : long.Parse(cursor[1..], CultureInfo.InvariantCulture);
        long limit = data["pagination"]?["limit"] is { } n ? Math.Min(50, Amount(n)) : 10;
        var remaining = CatalogLimit; long count = 0;
        JsonArray results = [];
        foreach (var p in rows.OfType<JsonObject>())
        {
            token.ThrowIfCancellationRequested();
            if (categories != null && (p["categories"] is not JsonArray cats || !cats.Any(c => categories.Contains(Str(c))))) continue;
            var vs = p["variants"]!.AsArray();
            if (currency != null && currency != Str(vs[0]!["currency"])) continue;
            var items = vs.OfType<JsonObject>().Where(v => Amount(v["amount"]) >= min && Amount(v["amount"]) <= max).ToList();
            if (items.Count == 0) continue;
            if (op.Name == "get_product")
            {
                if (Str(p["id"]) == Str(data["id"]) || items.Any(v => Str(v["id"]) == Str(data["id"]))) return Detail(p, items, data);
                continue;
            }
            if (ids != null)
            {
                items = items.Where((v, i) => ids.Contains(Str(v["id"])!) || i == 0 && ids.Contains(Str(p["id"])!)).ToList();
                if (items.Count == 0) continue;
            }
            else
            {
                if (count++ < offset || remaining <= 0 || results.Count >= limit) continue;
                items = [items[0]];
            }
            var (item, size) = Project(p, items, ids: ids);
            remaining -= size + (results.Count > 0 ? 1 : 0);
            if (remaining >= 0) results.Add(item);
            else if (lookup) throw new UcpError(400, "request_too_large", "Request fewer catalog identifiers.");
        }
        if (op.Name == "get_product") throw new UcpError(200, "not_found", "Product not found.");
        var result = new JsonObject { ["products"] = results };
        if (!lookup)
        {
            var end = offset + results.Count;
            var page = new JsonObject { ["has_next_page"] = end < count, ["total_count"] = count };
            if (end < count) page["cursor"] = "p" + end.ToString(CultureInfo.InvariantCulture);
            result["pagination"] = page;
        }
        return result;
    }
}

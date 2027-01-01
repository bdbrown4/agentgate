using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Public business facts shared by product and menu markup.</summary>
public sealed record CatalogBusiness(string Name, string Url, string Currency, string Type = "LocalBusiness",
    string Id = "#business", string? Description = null, string? Logo = null, string? City = null);
/// <summary>Only use a location that may be published to all readers.</summary>
public sealed record CatalogPickup(string Method, string Date, string Time, string TimeZone, string? PublicLocation = null);
/// <summary>Public product options, e.g. available sizes.</summary>
public sealed record CatalogProperty(string Name, string Value);
/// <summary>Use a decimal string for Price. Null Pickups means unrestricted availability.
/// An empty list means the business cannot promise a slot.</summary>
public sealed record CatalogProduct(string Name, string Url, string Sku, string Price,
    [property: System.Text.Json.Serialization.JsonRequired] long Inventory,
    string? Description = null, string? Image = null, bool HideInventoryLevel = false,
    CatalogProperty[]? Properties = null, CatalogPickup[]? Pickups = null);

/// <summary>Generate a bounded set of Schema.org fields from public data.</summary>
public static class CatalogMarkup
{
    private const string Schema = "https://schema.org";
    private static string Label(string value) => string.IsNullOrWhiteSpace(value)
        ? throw new ArgumentException("Expected a nonempty catalog string.") : value;

    private static string PublicUrl(string raw, string? parent = null)
    {
        var valid = parent == null ? Uri.TryCreate(Label(raw), UriKind.Absolute, out var url)
            : Uri.TryCreate(new Uri(parent), Label(raw), out url);
        if (!valid || url == null || url.Scheme is not ("http" or "https") || url.UserInfo.Length != 0 ||
            url.Host.Length == 0 || url.Port == 0 || raw.Contains('\\') || raw.Any(char.IsControl))
            throw new ArgumentException("Expected a public HTTP or HTTPS catalog URL.");
        return url.AbsoluteUri;
    }

    private static JsonObject Seller(CatalogBusiness b)
    {
        if (!Regex.IsMatch(b.Currency, @"\A[A-Z]{3}\z", RegexOptions.NonBacktracking))
            throw new ArgumentException("Expected an uppercase currency code.");
        return new() { ["@id"] = PublicUrl(b.Id, PublicUrl(b.Url)), ["@type"] = Label(b.Type), ["name"] = Label(b.Name) };
    }

    private static JsonObject Property(string name, string value) =>
        new() { ["@type"] = "PropertyValue", ["name"] = Label(name), ["value"] = Label(value) };

    private static JsonObject Item(CatalogBusiness b, CatalogProduct product, JsonObject vendor)
    {
        if (product.Inventory is < 0 or > 9007199254740991 ||
            !Regex.IsMatch(product.Price, @"\A[0-9]+(?:\.[0-9]+)?\z", RegexOptions.NonBacktracking))
            throw new ArgumentException("Expected nonnegative whole inventory and a decimal price.");
        var url = PublicUrl(product.Url, b.Url);
        var offer = new JsonObject
        {
            ["@type"] = "Offer",
            ["url"] = url,
            ["priceCurrency"] = b.Currency,
            ["price"] = product.Price,
            ["seller"] = vendor
        };
        if (!product.HideInventoryLevel)
            offer["inventoryLevel"] = new JsonObject { ["@type"] = "QuantitativeValue", ["value"] = product.Inventory };
        var props = new JsonArray();
        foreach (var p in product.Properties ?? []) props.Add(Property(p.Name, p.Value));
        if (product.Inventory == 0) offer["availability"] = Schema + "/OutOfStock";
        else if (product.Pickups is not { Length: 0 })
        {
            offer["availability"] = Schema + "/InStock";
            if (product.Pickups != null) offer["availableDeliveryMethod"] = Schema + "/OnSitePickup";
            foreach (var window in product.Pickups ?? [])
            {
                var when = Label(window.Date) + " · " + Label(window.Time);
                if (!string.IsNullOrEmpty(window.PublicLocation)) when += " · " + Label(window.PublicLocation);
                props.Add(Property(Label(window.Method) + " pickup (" + Label(window.TimeZone) + ")", when));
            }
        }
        var node = new JsonObject
        {
            ["@id"] = PublicUrl("#product", url),
            ["name"] = Label(product.Name),
            ["url"] = url,
            ["sku"] = Label(product.Sku),
            ["offers"] = offer
        };
        if (product.Description != null) node["description"] = Label(product.Description);
        if (!string.IsNullOrEmpty(product.Image)) node["image"] = PublicUrl(product.Image, url);
        if (props.Count > 0) node["additionalProperty"] = props;
        return node;
    }

    /// <summary>Standalone product with seller details.</summary>
    public static JsonObject ProductJsonLd(CatalogBusiness business, CatalogProduct product)
    {
        var node = Item(business, product, Seller(business));
        node["@context"] = Schema;
        node["@type"] = "Product";
        return node;
    }
    /// <summary>Pass null if items are unavailable, or an empty sequence for a known empty menu.</summary>
    public static JsonObject MenuJsonLd(CatalogBusiness business, IEnumerable<CatalogProduct>? items = null, string menuName = "Menu")
    {
        var node = Seller(business);
        node["@context"] = Schema;
        node["url"] = PublicUrl(business.Url);
        node["currenciesAccepted"] = business.Currency;
        if (!string.IsNullOrEmpty(business.Description)) node["description"] = Label(business.Description);
        if (!string.IsNullOrEmpty(business.Logo)) node["logo"] = PublicUrl(business.Logo, business.Url);
        if (!string.IsNullOrEmpty(business.City)) node["areaServed"] = new JsonObject { ["@type"] = "City", ["name"] = Label(business.City) };
        if (items != null)
        {
            var rows = new JsonArray();
            foreach (var product in items)
            {
                var item = Item(business, product, new JsonObject { ["@id"] = node["@id"]!.DeepClone() });
                item["@type"] = new JsonArray("MenuItem", "Product");
                rows.Add(item);
            }
            node["hasMenu"] = new JsonObject
            {
                ["@type"] = "Menu",
                ["@id"] = PublicUrl("#menu", business.Url),
                ["name"] = Label(menuName),
                ["hasMenuItem"] = rows
            };
        }
        return node;
    }
    /// <summary>Embed the result as JSON-LD script text, without HTML escaping a second time.</summary>
    public static string SerializeJsonLd(JsonNode value) => Arguments.StableStringify(value).Replace("<", "\\u003c");
}

/// <summary>Declarative WebMCP form attributes. The browser keeps manual submission.</summary>
public sealed class WebMcpForm
{
    private readonly bool active;
    /// <summary>Spread on a form after encoding with the host template engine.</summary>
    public IReadOnlyDictionary<string, string> Form { get; }
    /// <summary>Disable registration for hidden forms and duplicate tool names.</summary>
    public WebMcpForm(string name, string description, bool enabled = true, IEnumerable<string>? reservedNames = null)
    {
        active = enabled && Regex.IsMatch(name, @"\A[a-zA-Z0-9_.-]{1,128}\z", RegexOptions.NonBacktracking) &&
            !string.IsNullOrWhiteSpace(description) && reservedNames?.Contains(name, StringComparer.Ordinal) != true;
        Form = active ? new Dictionary<string, string> { ["toolname"] = name, ["tooldescription"] = description }
                      : new Dictionary<string, string>();
    }
    /// <summary>Preserve the ordinary field name whether or not a tool was registered.</summary>
    public Dictionary<string, string> Field(string name, string description, string? title = null)
    {
        var attrs = new Dictionary<string, string> { ["name"] = name };
        if (active && !string.IsNullOrWhiteSpace(name) && !string.IsNullOrWhiteSpace(description))
        {
            attrs["toolparamdescription"] = description;
            if (!string.IsNullOrWhiteSpace(title)) attrs["toolparamtitle"] = title;
        }
        return attrs;
    }
}

/// <summary>Explicit content preferences selected by the site owner.</summary>
public static class ContentSignals
{
    /// <summary>Format only supplied directives in a stable order.</summary>
    public static string ContentSignal(IReadOnlyDictionary<string, string> signals)
    {
        var values = new List<string>();
        foreach (var name in new[] { "search", "ai-input", "ai-train" })
        {
            if (!signals.TryGetValue(name, out var value)) continue;
            if (value is not ("yes" or "no")) throw new ArgumentException("Expected yes or no for " + name);
            values.Add(name + "=" + value);
        }
        return string.Join(", ", values);
    }
    /// <summary>Return a copy, retaining an existing Content-Signal header, even when empty.</summary>
    public static Dictionary<string, string> Headers(IReadOnlyDictionary<string, string> signals, IReadOnlyDictionary<string, string>? existing = null)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (key, value) in existing ?? new Dictionary<string, string>()) result[key] = value;
        if (!result.ContainsKey("Content-Signal") && ContentSignal(signals) is { Length: > 0 } field) result["Content-Signal"] = field;
        return result;
    }
}

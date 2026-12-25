using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private static readonly Regex ComponentName = new(
        @"\A[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]*[a-z0-9_])?)+\z", RegexOptions.NonBacktracking);

    internal static bool Revision(string? value) =>
        DateOnly.TryParseExact(value, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _);

    // Never dereference a URL supplied by a profile, even when checking authority.
    internal static bool ProfileUrl(JsonNode? value, string? name = null, Uri? local = null)
    {
        var raw = Text(value);
        if (string.IsNullOrEmpty(raw) || raw.Any(c => char.IsControl(c) || char.IsWhiteSpace(c) || c == '\\') ||
            !Uri.TryCreate(raw, UriKind.Absolute, out var url) || url.Host == "" || url.UserInfo != "" ||
            !raw.StartsWith(url.Scheme + "://", StringComparison.OrdinalIgnoreCase) ||
            raw[(url.Scheme.Length + 3)..].Split('/', '?', '#')[0].Contains('@')) return false;
        for (var i = raw.IndexOf('%'); i >= 0; i = raw.IndexOf('%', i + 1))
            if (!Uri.IsHexEncoding(raw, i)) return false;
        if (url.Scheme != "https") return url.Scheme == "http" && local?.Scheme == "http" &&
            url.Host is "localhost" or "127.0.0.1" or "[::1]" && local.Authority == url.Authority;
        if (name == null) return true;
        var host = url.IdnHost.TrimEnd('.');
        if (!host.Contains('.') || host.All(c => char.IsAsciiDigit(c) || c == '.')) return false;
        var prefix = string.Join('.', host.Split('.').Reverse());
        return name == prefix || name.StartsWith(prefix + ".", StringComparison.Ordinal);
    }

    private static bool PublicKeys(JsonNode? value)
    {
        if (value is not JsonArray keys) return false;
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var node in keys)
        {
            if (node is not JsonObject key || !Nonblank(key["kid"]) || !ids.Add(Text(key["kid"])!) ||
                !Nonblank(key["kty"]) || new[] { "d", "p", "q", "dp", "dq", "qi", "oth", "k" }.Any(key.ContainsKey)) return false;
            var kind = Text(key["kty"]);
            if (kind == "EC" && !Nonblank(key["y"]) ||
                kind is "EC" or "OKP" && (!Nonblank(key["x"]) || !Nonblank(key["crv"]))) return false;
        }
        return true;
    }

    private static (string, string) CheckProfile(Page page, bool advertised, Uri site)
    {
        if (!advertised && (page.Status != 200 || page.Media is "text/html" or "application/xhtml+xml"))
            return ("skip", "no public UCP profile detected");
        if (page.Status == 0) return ("fail", "advertised profile could not be read within the request limits");
        if (page.Status != 200) return ("fail", $"HTTP {page.Status} at /.well-known/ucp");
        if (page.Media != "application/json") return ("fail", "expected application/json");
        if (page.Document() is not JsonObject data) return ("fail", "invalid JSON");
        if (data["ucp"] is not JsonObject ucp || Text(ucp["version"]) is not string version || !Revision(version))
            return ("fail", "expected a dated ucp.version");
        foreach (var field in new[] { "keys", "signing_keys" })
            if (data.ContainsKey(field) && !PublicKeys(data[field]))
                return ("fail", "expected public keys with unique key IDs in " + field);
        if (version is not ("2026-04-08" or "2026-08-25")) return ("warn", "unverified UCP revision " + version);
        if (ucp.TryGetPropertyValue("supported_versions", out var revisions) &&
            (revisions is not JsonObject older || older.Any(p => !Revision(p.Key) ||
                string.CompareOrdinal(p.Key, version) >= 0 || !ProfileUrl(p.Value))))
            return ("fail", "ucp.supported_versions must map older revisions to HTTPS profile URLs");

        var transports = new SortedSet<string>(StringComparer.Ordinal);
        var count = 0;
        foreach (var field in new[] { "services", "capabilities", "payment_handlers" })
        {
            if (field == "capabilities" && !ucp.ContainsKey(field)) continue;
            if (ucp[field] is not JsonObject registry) return ("fail", "expected a ucp." + field + " object");
            foreach (var (name, declarations) in registry)
            {
                if (!ComponentName.IsMatch(name) || declarations is not JsonArray { Count: > 0 } entries)
                    return ("fail", "expected reverse-domain names and declaration arrays in ucp." + field);
                foreach (var node in entries)
                {
                    if (node is not JsonObject item || !Revision(Text(item["version"])))
                        return ("fail", "invalid declaration or component version in ucp." + field);
                    if (item.ContainsKey("config") && item["config"] is not JsonObject) return ("fail", "invalid config in ucp." + field);
                    if (item.ContainsKey("spec") && !ProfileUrl(item["spec"])) return ("fail", "expected an HTTPS spec URL in ucp." + field);
                    if (item.ContainsKey("schema") && !ProfileUrl(item["schema"], name))
                        return ("fail", "invalid schema URL or namespace authority in ucp." + field);
                    switch (field)
                    {
                        case "services":
                            var t = Text(item["transport"]);
                            if (t is not ("rest" or "a2a" or "embedded" or "mcp")) return ("fail", "invalid service transport");
                            if ((t != "embedded" || item.ContainsKey("endpoint")) && !ProfileUrl(item["endpoint"], local: site))
                                return ("fail", "expected an HTTPS service endpoint");
                            transports.Add(t);
                            break;
                        case "capabilities":
                            if (version == "2026-08-25" && !item.ContainsKey("schema")) return ("fail", "missing capability schema URL");
                            if (item.TryGetPropertyValue("extends", out var parents) &&
                                (parents is JsonArray list ? list.Count == 0 || list.Any(p => !ComponentName.IsMatch(Text(p) ?? "")) :
                                    !ComponentName.IsMatch(Text(parents) ?? ""))) return ("fail", "invalid capability extends declaration");
                            count++;
                            break;
                        case "payment_handlers":
                            if (!Nonblank(item["id"])) return ("fail", "missing payment handler ID");
                            break;
                    }
                }
            }
        }
        var summary = transports.Count == 0 ? "none" : string.Join(", ", transports);
        return ("pass", $"UCP {version}, capability declarations: {count}, transports: {summary}");
    }
}

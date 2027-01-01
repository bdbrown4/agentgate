using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Offline MCP Registry export and validation for fixed HTTPS endpoints.</summary>
public static class RegistryManifest
{
    /// <summary>Supported remote-only registry profile.</summary>
    public const string SchemaUrl = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";
    private const string Keys = "$schema name title description version websiteUrl icons remotes";
    private const RegexOptions Flags = RegexOptions.CultureInvariant | RegexOptions.NonBacktracking;
    private static readonly Regex Dns = new(@"\A[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\z", Flags);
    private static readonly Regex Url = new(@"\Ahttps://([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?(/[a-zA-Z0-9._~!$&'()*+,;=:@%/-]*)?\z", Flags);
    private static readonly Regex Local = new(@"(?:^|\.)(?:localhost|local|internal|home\.arpa|invalid|onion|lan|localtest\.me|lvh\.me|vcap\.me|nip\.io|sslip\.io|xip\.io|traefik\.me)\z", Flags);
    private static string Text(JsonNode? v) => v is JsonValue j && j.TryGetValue<string>(out var s) ? s : "";
    private static bool Domain(string host) => host.Contains('.') && host.Split('.').All(label => Dns.IsMatch(label));

    /// <summary>Check a reverse-DNS namespace and server segment.</summary>
    public static bool IsName(string? name)
        => name is { Length: <= 200 } && name.Split('/') is [var ns, var part] && Domain(ns) &&
           Regex.IsMatch(part, @"\A[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]\z", Flags);

    private static JsonObject Fields(JsonNode? value, string names, string path)
    {
        if (value is not JsonObject o) throw new FormatException(path + " must be an object");
        var allowed = names.Split(' ');
        if (o.Any(kv => !allowed.Contains(kv.Key))) throw new FormatException(path + " has unsupported fields");
        return o;
    }

    private static string Label(JsonNode? value, string field)
    {
        string s = Text(value);
        if (s.Length is 0 or > 200 || s.Trim().Trim('\ufeff') != s || s.EnumerateRunes().Count() > 100 ||
            s.Any(c => char.IsControl(c) || c is '\u2028' or '\u2029'))
            throw new FormatException(field + " must be a single line of 1–100 characters");
        try { _ = new UTF8Encoding(false, true).GetByteCount(s); }
        catch (EncoderFallbackException) { throw new FormatException(field + " must be valid Unicode"); }
        return s;
    }

    private static (string Host, int Port, string Path) Coordinate(JsonNode? value, string field, int limit = 4096)
    {
        var error = new FormatException(field + " must be a fixed public HTTPS URL without credentials, query or fragment");
        var s = Text(value);
        if (s.Length > limit) throw error;
        var m = Url.Match(s);
        if (!m.Success) throw error;
        var host = m.Groups[1].Value.ToLowerInvariant();
        var port = m.Groups[2].Success ? int.Parse(m.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture) : 443;
        if (host.Length > 253 || !Domain(host) || Local.IsMatch(host) || port is <= 0 or > 65535 ||
            !Regex.IsMatch(host.Split('.')[^1], "^[a-z]{2}", Flags)) throw error;
        for (var i = 0; i < s.Length; i++)
        {
            if (s[i] != '%') continue;
            if (i + 2 >= s.Length || !char.IsAsciiHexDigit(s[i + 1]) || !char.IsAsciiHexDigit(s[i + 2]) ||
                s[i + 1] == '7' && s[i + 2] is 'b' or 'B' or 'd' or 'D') throw error;
            i += 2;
        }
        var path = m.Groups[3].Value;
        var parts = (path.Length == 0 ? "" : path[1..]).Split('/');
        var segments = new List<string>();
        for (int i = 0; i < parts.Length; i++)
        {
            var dot = parts[i].Replace("%2e", ".", StringComparison.OrdinalIgnoreCase);
            if (dot is not ("." or "..")) { segments.Add(parts[i]); continue; }
            if (dot == ".." && segments.Count != 0) segments.RemoveAt(segments.Count - 1);
            if (i == parts.Length - 1) segments.Add("");
        }
        return (host, port, string.Join('/', segments));
    }

    private static void Icon(JsonNode? value, int index)
    {
        var path = $"icons[{index}]";
        var obj = Fields(value, "src mimeType sizes theme", path);
        Coordinate(obj["src"], path + ".src", 255);
        if (obj.ContainsKey("mimeType") && Text(obj["mimeType"]) is not ("image/png" or "image/jpeg" or "image/jpg" or "image/svg+xml" or "image/webp"))
            throw new FormatException(path + ".mimeType must be a supported image type");
        if (obj.ContainsKey("theme") && Text(obj["theme"]) is not ("light" or "dark"))
            throw new FormatException(path + ".theme must be light or dark");
        if (obj.ContainsKey("sizes") && (obj["sizes"] is not JsonArray sizes || sizes.Any(s =>
            Text(s).Length > 4096 || !Regex.IsMatch(Text(s), @"\A(?:[0-9]+x[0-9]+|any)\z", Flags))))
            throw new FormatException(path + ".sizes must use WxH or any");
    }

    private static JsonObject Parse(JsonNode? data, bool card)
    {
        var doc = Fields(data, card ? Keys + " capabilities protocolVersion supportedProtocolVersions transport" : Keys, card ? "connection card" : "server.json");
        if (Text(doc["$schema"]) != (card ? AgentGateway.ServerCardSchemaUrl : SchemaUrl)) throw new FormatException("unsupported $schema");
        if (!IsName(Text(doc["name"]))) throw new FormatException("name must identify a server in a reverse-DNS namespace");
        var version = Text(doc["version"]);
        if (version.Length > 255 || !Regex.IsMatch(version, @"\A[A-Za-z0-9][A-Za-z0-9._+-]*\z", Flags) ||
            Regex.IsMatch(version, @"\Alatest\z|(?:^|\.)x(?:[.+-]|\z)", Flags | RegexOptions.IgnoreCase))
            throw new FormatException("version must be a specific release");
        if (doc["remotes"] is not JsonArray { Count: > 0 } remotes)
            throw new FormatException("remotes must contain at least one public endpoint");
        var endpoints = new JsonArray();
        var output = new JsonObject
        {
            ["$schema"] = SchemaUrl,
            ["name"] = Text(doc["name"]),
            ["description"] = Label(doc["description"], "description"),
            ["version"] = version,
            ["remotes"] = endpoints
        };
        var urls = new HashSet<(string, int, string)>();
        var hosts = new HashSet<string>();
        for (int i = 0; i < remotes.Count; i++)
        {
            var path = $"remotes[{i}]";
            var item = Fields(remotes[i], card ? "type url supportedProtocolVersions" : "type url", path);
            if (Text(item["type"]) is not ("streamable-http" or "sse")) throw new FormatException(path + ".type must be streamable-http or sse");
            var key = Coordinate(item["url"], path + ".url");
            if (!urls.Add(key)) throw new FormatException(path + " repeats an endpoint");
            hosts.Add(key.Host);
            endpoints.Add(Efficiency.PickFields(item, "type", "url"));
        }
        if (hosts.Count > 32) throw new FormatException("remotes exceed the 32-host registry limit");
        if (doc.TryGetPropertyValue("transport", out var tr))
        {
            Fields(tr, "type url", "transport");
            if (!endpoints.Any(r => JsonNode.DeepEquals(r, tr))) throw new FormatException("transport must match a listed remote");
        }
        if (doc.ContainsKey("title")) output["title"] = Label(doc["title"], "title");
        if (doc.ContainsKey("websiteUrl"))
        {
            Coordinate(doc["websiteUrl"], "websiteUrl");
            output["websiteUrl"] = Text(doc["websiteUrl"]);
        }
        if (doc.ContainsKey("icons"))
        {
            if (doc["icons"] is not JsonArray icons) throw new FormatException("icons must be an array");
            for (int i = 0; i < icons.Count; i++) Icon(icons[i], i);
            output["icons"] = icons.DeepClone();
        }
        var compact = Arguments.StableStringify(output);
        if (Encoding.UTF8.GetByteCount(compact) + 5 * compact.Count(c => c is '<' or '>' or '&') > 128 * 1024)
            throw new FormatException("server.json exceeds the 128 KiB registry limit");
        return output;
    }

    /// <summary>Convert a reviewed connection card to a fresh manifest or throw FormatException.</summary>
    public static JsonObject Build(JsonNode? card)
    {
        try { return Parse(card, true); }
        catch (Exception e) when (e is ArgumentException or JsonException or InvalidOperationException)
        { throw new FormatException("invalid card"); }
    }

    /// <summary>Return the first issue, or null on success. Never performs a DNS lookup.</summary>
    public static string? Validate(JsonNode? manifest)
    {
        try { Parse(manifest, false); return null; }
        catch (FormatException e) { return e.Message; }
        catch (Exception e) when (e is ArgumentException or JsonException or InvalidOperationException) { return "invalid server.json"; }
    }
}

using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

/// <summary>Bounded JSON Schema validation and optional response shaping.</summary>
public static class GatewaySchema
{
    private const string Marker = "x-agentgate-compact";
    private static readonly string[] Unsupported = ("not if then else dependentRequired dependentSchemas dependencies " +
        "minProperties maxProperties propertyNames patternProperties unevaluatedProperties additionalItems prefixItems " +
        "contains minContains maxContains unevaluatedItems multipleOf $dynamicRef $recursiveRef").Split(' ');

    private static bool Number(JsonNode? value, out double result)
    {
        result = 0;
        return value?.GetValueKind() == JsonValueKind.Number &&
            double.TryParse(value.ToJsonString(), NumberStyles.Float, CultureInfo.InvariantCulture, out result) &&
            double.IsFinite(result);
    }

    private static bool Format(string text, string? fmt)
    {
        bool Match(string p) => Regex.IsMatch(text, p, RegexOptions.NonBacktracking | RegexOptions.CultureInvariant);
        switch (fmt)
        {
            case "byte":
                try { return Convert.ToBase64String(Convert.FromBase64String(text)) == text; }
                catch (FormatException) { return false; }
            case "date":
                return DateOnly.TryParseExact(text, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _);
            case "time":
                return Match(@"\A(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z");
            case "date-time":
                return text.Length > 10 && text[10] is 'T' or 't' && Format(text[..10], "date") && Format(text[11..], "time");
            case "hostname":
                return text.Length <= 253 && text.Split('.').All(label => Regex.IsMatch(label,
                    @"\A[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\z", RegexOptions.NonBacktracking));
            case "email":
                var parts = text.Split('@');
                return parts.Length == 2 && parts[0].Length is > 0 and <= 64 && text.Length <= 254 &&
                    parts[0].Split('.').All(p => Regex.IsMatch(p, @"\A[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+\z")) &&
                    Format(parts[1], "hostname");
            case "ipv4":
            case "ipv6":
                return !text.Contains('%') && IPAddress.TryParse(text, out var ip) && (fmt == "ipv6"
                    ? ip.AddressFamily == AddressFamily.InterNetworkV6 && !text.StartsWith('[')
                    : ip.AddressFamily == AddressFamily.InterNetwork && ip.ToString() == text);
            case "uuid": return text.Length == 36 && Guid.TryParseExact(text, "D", out _);
            case "uri":
            case "uri-reference":
            case "url":
                return !text.Any(char.IsWhiteSpace) && !text.Contains('\\') &&
                    Uri.TryCreate(text, fmt == "uri-reference" ? UriKind.RelativeOrAbsolute : UriKind.Absolute, out var u)
                    && (fmt != "url" || u.Scheme is "http" or "https");
            default: return true;
        }
    }

    /// <summary>Check a JSON argument or output. Returns null on success. No remote references are fetched.</summary>
    public static string? Validate(JsonObject schema, JsonNode? data, bool output = false)
    {
        var remaining = output ? 500_000 : 50_000;
        var budget = 8_000_000;
        Dictionary<string, Regex> patterns = [];
        string? Visit(JsonNode? contract, JsonNode? value, int depth, string path)
        {
            if (--remaining < 0 || depth > 64) throw new InvalidDataException("schema validation exceeds the work limit");
            if (contract is JsonValue b && b.TryGetValue<bool>(out var allowed)) return allowed ? null : path + ": not permitted";
            if (contract is not JsonObject s || Unsupported.Any(s.ContainsKey))
                throw new InvalidDataException("invalid or unsupported schema");
            if (s.ContainsKey("$ref"))
            {
                if (Str(s["$ref"]) is not { } reference || !reference.StartsWith('#'))
                    throw new InvalidDataException("only local references are supported");
                var pointer = Uri.UnescapeDataString(reference[1..]);
                if (pointer.Length > 0 && !pointer.StartsWith('/')) throw new InvalidDataException("invalid pointer");
                JsonNode? node = schema;
                foreach (var token in pointer.Split('/').Skip(1))
                {
                    var key = token.Replace("~1", "/").Replace("~0", "~");
                    node = node is JsonArray a && int.TryParse(key, out var index) && index >= 0 && index < a.Count
                        ? a[index] : (node as JsonObject)?[key];
                }
                if (Visit(node, value, depth + 1, path) is { } failure) return failure;
            }
            foreach (var key in new[] { "anyOf", "oneOf", "allOf" })
            {
                if (!s.ContainsKey(key)) continue;
                if (s[key] is not JsonArray { Count: > 0 } choices) throw new InvalidDataException("invalid alternatives");
                var matches = choices.Count(sub => Visit(sub, value, depth + 1, path) == null);
                if (matches == 0 || key == "oneOf" && matches != 1 || key == "allOf" && matches != choices.Count)
                    return path + ": " + key;
            }
            var numeric = Number(value, out var number);
            if (s.ContainsKey("type"))
            {
                var kinds = s["type"] is JsonArray types ? types.Select(Str).ToArray() : [Str(s["type"])];
                var matches = false;
                foreach (var kind in kinds)
                    matches |= kind switch
                    {
                        "null" => value == null, "string" => Str(value) != null, "boolean" => value?.GetValueKind() is JsonValueKind.True or JsonValueKind.False,
                        "object" => value is JsonObject, "array" => value is JsonArray,
                        "integer" => numeric && Math.Truncate(number) == number, "number" => numeric,
                        _ => throw new InvalidDataException("invalid schema type")
                    };
                if (!matches) return path + ": expected " + string.Join(" or ", kinds);
            }
            if (s.ContainsKey("const") && !JsonNode.DeepEquals(s["const"], value)) return path + ": unexpected value";
            if (s.ContainsKey("enum") && !(s["enum"] as JsonArray)?.Any(v => JsonNode.DeepEquals(v, value)) == true)
                return path + ": outside enum";
            if (numeric)
                foreach (var key in new[] { "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum" })
                {
                    if (!s.ContainsKey(key)) continue;
                    if (!Number(s[key], out var limit)) throw new InvalidDataException("invalid limit");
                    if (key == "minimum" && number < limit || key == "maximum" && number > limit ||
                        key == "exclusiveMinimum" && number <= limit || key == "exclusiveMaximum" && number >= limit)
                        return path + ": " + key;
                }
            bool Outside(string suffix, int size) => Number(s["min" + suffix], out var min) && size < min ||
                Number(s["max" + suffix], out var max) && size > max;
            if (value is JsonObject map)
            {
                if (s["required"] is JsonArray required)
                    foreach (var key in required)
                        if (!map.ContainsKey(Str(key)!)) return path + "." + Str(key) + ": required";
                var props = s["properties"] as JsonObject;
                foreach (var (key, child) in map)
                {
                    var sub = props?[key] ?? s["additionalProperties"];
                    if (sub != null && Visit(sub, child, depth + 1, path + "." + key) is { } error) return error;
                }
            }
            if (value is JsonArray list)
            {
                if (Outside("Items", list.Count)) return path + ": invalid array size";
                HashSet<string> distinct = [];
                var unique = Bool(s["uniqueItems"]);
                for (var i = 0; i < list.Count; i++)
                {
                    if (unique && !distinct.Add(Canonical(list[i]))) return path + ": duplicate items";
                    if (s["items"] != null && Visit(s["items"], list[i], depth + 1, $"{path}[{i}]") is { } error)
                        return error;
                }
            }
            if (Str(value) is { } text)
            {
                var length = text.EnumerateRunes().Count();
                if (Outside("Length", length)) return path + ": invalid length";
                if (s.ContainsKey("pattern"))
                {
                    if (Str(s["pattern"]) is not { } pattern || pattern.Length > 512 || length > 4096 ||
                        (budget -= (length + 1) * (pattern.Length + 1)) < 0) throw new InvalidDataException("schema pattern exceeds the work limit");
                    if (!patterns.TryGetValue(pattern, out var regex))
                    {
                        regex = new Regex(pattern, RegexOptions.NonBacktracking | RegexOptions.CultureInvariant,
                            TimeSpan.FromMilliseconds(50));
                        patterns[pattern] = regex;
                    }
                    if (!regex.IsMatch(text)) return path + ": pattern mismatch";
                }
                if (!Format(text, Str(s["format"]))) return path + ": invalid format";
            }
            return null;
        }
        try { return Visit(schema, data, 0, "$"); }
        catch (InvalidDataException ex) { return ex.Message; }
        catch (Exception ex) when (ex is ArgumentException or RegexMatchTimeoutException or NotSupportedException
            or InvalidOperationException or FormatException) { return "invalid schema"; }
    }

    internal static string Canonical(JsonNode? n) => n switch
    {
        null => "null",
        JsonObject obj => "{" + string.Join(",", obj.OrderBy(p => p.Key, StringComparer.Ordinal)
            .Select(p => JsonSerializer.Serialize(p.Key) + ":" + Canonical(p.Value))) + "}",
        JsonArray arr => "[" + string.Join(",", arr.Select(Canonical)) + "]",
        _ => n.ToJsonString()
    };

    private sealed record Change(JsonObject? Small, Func<JsonNode?, JsonNode?>? Apply, bool Remove = false);

    internal static Func<JsonNode?, JsonNode?>? Compact(JsonObject tool)
    {
        if (tool["outputSchema"] is not JsonObject root) return null;
        var references = false;
        static ArgumentException Invalid() => new("Invalid or ambiguous compact projection.");
        Change? Walk(JsonObject? node, bool named = false)
        {
            if (node == null) return null;
            references |= new[] { "$ref", "$dynamicRef", "$id", "$anchor", "$dynamicAnchor", "$recursiveRef", "$recursiveAnchor" }.Any(node.ContainsKey);
            var remove = node.ContainsKey(Marker);
            if (remove && (!named || Str(node[Marker]) != "omit")) throw Invalid();
            node.Remove(Marker);
            foreach (var path in Unsupported.Concat(["$defs", "definitions", "allOf", "oneOf", "anyOf", "additionalProperties", "contentSchema"]))
                if (node[path]?.ToJsonString().Contains("\"" + Marker + "\"", StringComparison.Ordinal) == true) throw Invalid();
            Dictionary<string, Change> changes = [];
            var small = Copy(node);
            if (node["properties"] is JsonObject props)
                foreach (var (key, child) in props)
                    if (Walk(child as JsonObject, true) is { } step)
                    {
                        changes.Add(key, step);
                        var map = small["properties"]!.AsObject();
                        if (!step.Remove) map[key] = step.Small;
                        else if (node["additionalProperties"]?.GetValueKind() == JsonValueKind.False) map.Remove(key);
                        else map[key] = false;
                    }
            var items = Walk(node["items"] as JsonObject);
            if (remove) return new(null, null, true);
            if (items == null && changes.Count == 0) return null;
            if (items != null && changes.Count != 0 || Unsupported.Concat(["oneOf", "allOf", "anyOf", "const", "enum"]).Any(node.ContainsKey))
                throw Invalid();
            var kind = items == null ? "object" : "array";
            if (node["type"] is JsonArray kinds && (kinds.All(k => Str(k) != kind) || kinds.Any(k => Str(k) != kind && Str(k) != "null"))
                || Str(node["type"]) is { } type && type != kind) throw Invalid();
            foreach (var key in new[] { "default", "example", "examples" }) small.Remove(key);
            if (items != null)
            {
                small["items"] = items.Small;
                small.Remove("uniqueItems");
                return new(small, value => value is JsonArray list
                    ? new JsonArray(list.Select(items.Apply!).ToArray()) : value?.DeepClone());
            }
            if (node["required"] is JsonArray required)
                small["required"] = Strings(required.Select(k => Str(k)!).Where(k => !changes.TryGetValue(k, out var change) || !change.Remove));
            return new(small, value =>
            {
                if (value is not JsonObject original) return value?.DeepClone();
                var projected = Copy(original);
                foreach (var (k, change) in changes)
                {
                    if (change.Remove) projected.Remove(k);
                    else if (original.ContainsKey(k)) projected[k] = change.Apply!(original[k]);
                }
                return projected;
            });
        }
        if (Walk(root) is not { } plan) return null;
        var input = tool["inputSchema"]!.AsObject();
        if (references || Str(root["type"]) != "object" || Str(input["type"]) != "object" ||
            Unsupported.Concat(["$ref", "allOf", "anyOf", "oneOf", "const", "enum"]).Any(input.ContainsKey) ||
            (input["required"] as JsonArray)?.Any(k => Str(k) == "responseMode") == true) throw Invalid();
        input["properties"] ??= new JsonObject();
        if (input["properties"]!.AsObject().ContainsKey("responseMode")) throw Invalid();
        input["properties"]!["responseMode"] = new JsonObject
        {
            ["type"] = "string", ["enum"] = Strings(["full", "compact"]), ["default"] = "full",
            ["description"] = "Choose compact to omit optional detail. Full is the default."
        };
        tool["description"] = (Str(tool["description"])?.Trim() + " Use responseMode: \"compact\" for a smaller result. Omit it for the full result.").Trim();
        tool["outputSchema"] = new JsonObject { ["type"] = "object", ["anyOf"] = new JsonArray(Copy(root), plan.Small) };
        return plan.Apply;
    }
}

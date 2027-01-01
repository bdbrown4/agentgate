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

    private static bool Number(JsonNode? value, out JsonNumber result) => JsonNumber.Read(value, out result);

    internal static bool Uuid(string? value) => value?.Length == 36 &&
        Regex.IsMatch(value, @"\A[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}\z", RegexOptions.NonBacktracking);

    // Build a bounded diagnostic only on failure. Passing the parent's key
    // by reference avoids copying a large key for every successful array item.
    private sealed record FieldPath(FieldPath? Parent = null, string? Key = null, int Index = 0)
    {
        public override string ToString()
        {
            if (Parent == null) return "$";
            var prior = Parent.ToString();
            if (prior.Length > 512) return prior;
            return Key == null ? $"{prior}[{Index}]" :
                prior + "." + DisplayText.Limit(Key, 96) + (Key.Length > 96 ? "…" : "");
        }
    }

    private static bool ValidEscapes(string text, char prefix)
    {
        for (int i = 0; i < text.Length; i++)
        {
            if (text[i] != prefix) continue;
            if (prefix == '%')
            {
                if (i + 2 >= text.Length || !Uri.IsHexDigit(text[++i]) || !Uri.IsHexDigit(text[++i])) return false;
            }
            else if (++i >= text.Length || text[i] is not ('0' or '1')) return false;
        }
        return true;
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
                return DateOnly.TryParseExact(text.StartsWith("0000-", StringComparison.Ordinal) ? "2000" + text[4..] : text, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _);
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
            case "uuid": return Uuid(text);
            case "uri":
            case "uri-reference":
            case "url":
                if (text.Any(c => char.IsWhiteSpace(c) || c < 32 || c == '\u007f' || c == '\ufeff' || c == '\\')
                    || !ValidEscapes(text, '%')) return false;
                if (fmt == "url" && !Match(@"\A[Hh][Tt][Tt][Pp][Ss]?://")) return false;
                if (fmt == "uri" && !Match(@"\A[a-zA-Z][a-zA-Z0-9.+-]*:")) return false;
                // Uri.TryCreate alone accepts a slash-prefixed file path as an absolute URI.
                var sep = text.IndexOf(':');
                var scheme = sep > 0 ? text[..sep].ToLowerInvariant() : "";
                if (scheme is "http" or "https" or "ftp" or "ws" or "wss")
                    text = scheme + "://" + text[(sep + 1)..].TrimStart('/');
                Uri? u;
                bool valid = fmt == "uri-reference"
                    ? Uri.TryCreate(new Uri("https://example.invalid/"), text, out u)
                    : Uri.TryCreate(text, UriKind.Absolute, out u);
                if (!valid || u == null) return false;
                if (u.HostNameType == UriHostNameType.Dns && Regex.IsMatch(u.Host, @"(?:^|\.)[0-9]+\.?\z",
                    RegexOptions.NonBacktracking)) return false;
                return fmt != "url" || u.Scheme is "http" or "https";
            default: return true;
        }
    }

    /// <summary>Check a JSON argument or output. Returns null on success. No remote references are fetched.</summary>
    public static string? Validate(JsonObject schema, JsonNode? data, bool output = false) =>
        Validate(schema, data, output, strictFormats: false);

    /// <summary>Apply the input or output budget and optionally reject unknown format annotations.</summary>
    public static string? Validate(JsonObject schema, JsonNode? data, bool output, bool strictFormats)
    {
        var remaining = output ? 500_000 : 50_000;
        var budget = 4_000_000;
        var sourceBudget = 32_768;
        Dictionary<string, SchemaPattern> patterns = [];
        void Charge(int depth)
        {
            if (depth > 64) throw new InvalidDataException("Schema nesting exceeds the depth limit");
            if (--remaining < 0) throw new InvalidDataException("schema validation exceeds the work limit");
        }
        bool Equal(JsonNode? a, JsonNode? b, int depth)
        {
            Charge(depth);
            if (a is JsonObject map)
                return b is JsonObject other && map.Count == other.Count &&
                       map.All(p => other.TryGetPropertyValue(p.Key, out var rhs) && Equal(p.Value, rhs, depth + 1));
            if (a is JsonArray list)
                return b is JsonArray items && list.Count == items.Count && list.Zip(items).All(x => Equal(x.First, x.Second, depth + 1));
            if (Number(a, out var left)) return Number(b, out var right) && left == right;
            return JsonNode.DeepEquals(a, b);
        }
        void ChargeTree(JsonNode? item, int depth)
        {
            Charge(depth);
            if (item is JsonArray list)
                foreach (var child in list) ChargeTree(child, depth + 1);
            else if (item is JsonObject map)
                foreach (var p in map) ChargeTree(p.Value, depth + 1);
        }
        string? Visit(JsonNode? contract, JsonNode? value, int depth, FieldPath path)
        {
            Charge(depth);
            if (contract is JsonValue b && b.TryGetValue<bool>(out var allowed)) return allowed ? null : path + ": not allowed";
            if (contract is not JsonObject s) throw new InvalidDataException("invalid schema");
            var numeric = Number(value, out var number);
            if (s.ContainsKey("type"))
            {
                var kinds = s["type"] is JsonArray types ? types.Select(Str).ToArray() : [Str(s["type"])];
                if (kinds.Length == 0) throw new InvalidDataException("invalid type");
                var matches = false;
                foreach (var kind in kinds)
                    matches |= kind switch
                    {
                        "null" => value == null,
                        "string" => Str(value) != null,
                        "boolean" => value?.GetValueKind() is JsonValueKind.True or JsonValueKind.False,
                        "object" => value is JsonObject,
                        "array" => value is JsonArray,
                        "integer" => numeric && number.Integer,
                        "number" => numeric,
                        _ => throw new InvalidDataException("invalid schema type")
                    };
                if (!matches) return path + ": expected " + string.Join(" or ", kinds);
            }
            if (Unsupported.Any(s.ContainsKey)) throw new InvalidDataException("unsupported schema");
            foreach (var key in new[] { "exclusiveMinimum", "exclusiveMaximum" })
            {
                if (!s.ContainsKey(key)) continue;
                if (!Number(s[key], out var bound)) throw new InvalidDataException("invalid exclusive limit");
                if (numeric && (key == "exclusiveMinimum" ? number.CompareTo(bound) <= 0 : number.CompareTo(bound) >= 0)) return path + ": " + key;
            }
            if (s.ContainsKey("$ref"))
            {
                if (Str(s["$ref"]) is not { } reference || !reference.StartsWith('#'))
                    throw new InvalidDataException("only local references are supported");
                if (!ValidEscapes(reference, '%')) throw new InvalidDataException("invalid pointer escape");
                var pointer = Uri.UnescapeDataString(reference[1..]);
                if (pointer.Length > 0 && (!pointer.StartsWith('/') || !ValidEscapes(pointer, '~'))) throw new InvalidDataException("invalid pointer");
                JsonNode? node = schema;
                foreach (var token in pointer.Split('/').Skip(1))
                {
                    var key = token.Replace("~1", "/").Replace("~0", "~");
                    node = node is JsonArray a && int.TryParse(key, NumberStyles.None, CultureInfo.InvariantCulture, out var index)
                        && key == index.ToString(CultureInfo.InvariantCulture) && index >= 0 && index < a.Count
                        ? a[index] : (node as JsonObject)?[key];
                }
                if (Visit(node, value, depth + 1, path) is { } failure) return failure;
            }
            foreach (var key in new[] { "allOf", "anyOf", "oneOf" })
            {
                if (!s.ContainsKey(key)) continue;
                if (s[key] is not JsonArray { Count: > 0 } choices) throw new InvalidDataException("invalid alternatives");
                var matches = 0;
                foreach (var sub in choices)
                {
                    if (Visit(sub, value, depth + 1, path) is not { } issue) matches++;
                    else if (key == "allOf") return issue;
                }
                if (matches == 0 || key == "oneOf" && matches != 1 || key == "allOf" && matches != choices.Count)
                    return path + ": " + key;
            }
            if (s.ContainsKey("const") && !Equal(s["const"], value, depth)) return path + ": unexpected value";
            if (s.ContainsKey("enum") && s["enum"] is not JsonArray) throw new InvalidDataException("invalid enum");
            if (s["enum"] is JsonArray values && !values.Any(v => Equal(v, value, depth)))
                return path + ": outside enum";
            if (numeric)
                foreach (var key in new[] { "minimum", "maximum" })
                {
                    if (!s.ContainsKey(key)) continue;
                    if (!Number(s[key], out var limit)) throw new InvalidDataException("invalid limit");
                    if (key == "minimum" && number.CompareTo(limit) < 0 || key == "maximum" && number.CompareTo(limit) > 0)
                        return path + ": " + key;
                }
            long Bound(string key, long fallback)
            {
                if (!s.TryGetPropertyValue(key, out var bound)) return fallback;
                if (!JsonNumber.SafeInteger(bound, out long limit) || limit < 0)
                    throw new InvalidDataException("invalid " + key);
                return limit;
            }
            bool Outside(string suffix, int size)
            {
                var min = Bound("min" + suffix, 0);
                var max = Bound("max" + suffix, long.MaxValue);
                return size < min || size > max;
            }
            if (value is JsonObject map)
            {
                if (s.ContainsKey("required") && s["required"] is not JsonArray)
                    throw new InvalidDataException("invalid required");
                if (s["required"] is JsonArray required)
                    foreach (var key in required)
                    {
                        if (Str(key) is not string name) throw new InvalidDataException("invalid required");
                        if (!map.ContainsKey(name)) return new FieldPath(path, name) + ": required";
                    }
                var props = s["properties"] as JsonObject;
                foreach (var (key, child) in map)
                {
                    var sub = props?[key];
                    if (props?.ContainsKey(key) != true)
                    {
                        if (!s.TryGetPropertyValue("additionalProperties", out sub) || Bool(sub)) continue;
                        if (sub?.GetValueKind() is JsonValueKind.False) return new FieldPath(path, key) + ": not allowed";
                    }
                    if (Visit(sub, child, depth + 1, new(path, key)) is { } error) return error;
                }
            }
            if (value is JsonArray list)
            {
                if (Outside("Items", list.Count)) return path + ": invalid array size";
                HashSet<string> distinct = [];
                if (s.ContainsKey("uniqueItems") && s["uniqueItems"]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False))
                    throw new InvalidDataException("invalid uniqueItems");
                var unique = Bool(s["uniqueItems"]);
                for (var i = 0; unique && i < list.Count; i++)
                {
                    ChargeTree(list[i], depth + 1);
                    if (!distinct.Add(Doctor.Canonical(list[i], "data", exactNumbers: true))) return path + ": duplicate items";
                }
                if (s.ContainsKey("items"))
                    for (var i = 0; i < list.Count; i++)
                        if (Visit(s["items"], list[i], depth + 1, new(path, Index: i)) is { } error) return error;
            }
            if (Str(value) is { } text)
            {
                var length = text.EnumerateRunes().Count();
                if (Outside("Length", length)) return path + ": invalid length";
                if (s.ContainsKey("pattern"))
                {
                    if (Str(s["pattern"]) is not { } pattern || pattern.Length > 512 || text.Length > 4096)
                        throw new InvalidDataException("Oversized pattern or input");
                    if ((budget -= (text.Length + 1) * (pattern.Length + 1)) < 0) throw new InvalidDataException("schema pattern exceeds the work limit");
                    if (!patterns.TryGetValue(pattern, out var regex))
                    {
                        if ((sourceBudget -= pattern.Length + 1) < 0) throw new InvalidDataException("pattern compilation exceeds the work limit");
                        regex = new SchemaPattern(pattern);
                        patterns[pattern] = regex;
                    }
                    if (!regex.IsMatch(text)) return path + ": pattern mismatch";
                }
                if (s.ContainsKey("format"))
                {
                    if (Str(s["format"]) is not { } format || strictFormats && format is not ("password" or "byte"
                        or "date" or "time" or "date-time" or "email" or "hostname" or "ipv4" or "ipv6" or "uuid"
                        or "uri" or "uri-reference" or "url")) throw new InvalidDataException("invalid or unsupported format");
                    if (!Format(text, format)) return path + ": invalid format";
                }
            }
            return null;
        }
        try { return Visit(schema, data, 0, new()); }
        catch (InvalidDataException ex) { return ex.Message; }
        catch (Exception ex) when (ex is ArgumentException or RegexMatchTimeoutException or NotSupportedException
            or InvalidOperationException or FormatException)
        { return "invalid schema"; }
    }

    private sealed record Change(JsonObject? Small, Func<JsonNode?, JsonNode?>? Apply, bool Remove = false);

    private static readonly string[] CompactInputConstraints = [
        "$ref", "$dynamicRef", "$recursiveRef", "allOf", "anyOf", "oneOf", "not", "if", "const", "enum",
        "minProperties", "maxProperties", "patternProperties", "dependentSchemas", "dependentRequired", "dependencies", "propertyNames"
    ];
    private static readonly string[] CompactOutputConstraints = [
        "allOf", "anyOf", "oneOf", "prefixItems", "not", "if", "then", "else", "const", "enum",
        "dependencies", "dependentRequired", "dependentSchemas", "minProperties", "maxProperties", "patternProperties",
        "propertyNames", "unevaluatedProperties", "contains", "minContains", "maxContains", "additionalItems", "unevaluatedItems"
    ];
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
            // Visit schema positions only. A literal in an example can have a
            // property called x-agentgate-compact without opting into projection.
            foreach (var key in new[] { "$defs", "definitions", "dependentSchemas", "dependencies", "patternProperties" })
                if (node[key] is JsonObject map && map.Any(kv => Walk(kv.Value as JsonObject) != null)) throw Invalid();
            foreach (var key in new[] { "allOf", "anyOf", "oneOf", "items", "prefixItems" })
                if (node[key] is JsonArray alternatives && alternatives.Any(v => Walk(v as JsonObject) != null)) throw Invalid();
            foreach (var key in new[] { "not", "if", "then", "else", "contains", "propertyNames", "additionalProperties",
                "additionalItems", "unevaluatedProperties", "unevaluatedItems", "contentSchema" })
                if (Walk(node[key] as JsonObject) != null) throw Invalid();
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
            if (items != null && changes.Count != 0 || CompactOutputConstraints.Any(node.ContainsKey))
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
            CompactInputConstraints.Any(input.ContainsKey) ||
            (input["required"] as JsonArray)?.Any(k => Str(k) == "responseMode") == true) throw Invalid();
        input["properties"] ??= new JsonObject();
        if (input["properties"]!.AsObject().ContainsKey("responseMode")) throw Invalid();
        input["properties"]!["responseMode"] = new JsonObject
        {
            ["type"] = "string",
            ["enum"] = Strings(["full", "compact"]),
            ["default"] = "full",
            ["description"] = "Choose compact to omit optional detail. Full is the default."
        };
        tool["description"] = (Str(tool["description"])?.Trim() + " Use responseMode: \"compact\" for a smaller result. Omit it for the full result.").Trim();
        tool["outputSchema"] = new JsonObject { ["type"] = "object", ["anyOf"] = new JsonArray(Copy(root), plan.Small) };
        return plan.Apply;
    }
}

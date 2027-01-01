using System.Text;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private sealed record Case(string Name, JsonObject Args, JsonObject Expect);

    private static bool Safe(JsonNode? v) => v switch
    {
        JsonArray a => a.All(Safe),
        JsonObject o => o.All(p => p.Key is not ("__proto__" or "prototype" or "constructor") && Safe(p.Value)),
        JsonValue s when s.GetValueKind() == System.Text.Json.JsonValueKind.String => Text(s) != null,
        JsonValue n when n.GetValueKind() == System.Text.Json.JsonValueKind.Number =>
            Number(n) is double d && Math.Abs(d) <= 9007199254740991d,
        _ => true
    };

    private static List<Case> LoadPlan(string? path, string[] allow)
    {
        if (path == null && allow.Length == 0) return [];
        try
        {
            Require(path != null && allow.Length > 0 && !path.StartsWith("//", StringComparison.Ordinal)
                && !path.StartsWith(@"\\", StringComparison.Ordinal) && allow.Distinct().Count() == allow.Length);
            var file = new FileInfo(path!);
            Require(file.Exists && file.Length is > 0 and <= 65536 &&
                (file.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) == 0);
            using var stream = file.OpenRead();
            var buffer = new byte[65537];
            int length = stream.ReadAtLeast(buffer, buffer.Length, throwOnEndOfStream: false);
            Require(length is > 0 and <= 65536);
            // JsonNode can postpone string decoding until after the child starts.
            _ = Utf8.GetCharCount(buffer, 0, length);
            var root = Parse(buffer.AsSpan(0, length)) as JsonObject;
            Require(root is { Count: 1 } && root["cases"] is JsonArray { Count: > 0 and <= 20 } && Safe(root));
            var plan = new List<Case>();
            foreach (var item in (JsonArray)root!["cases"]!)
            {
                var c = item as JsonObject;
                Require(c is { Count: 3 } && Text(c["tool"]) is string name && ToolName.IsMatch(name)
                    && c["arguments"] is JsonObject && c["expect"] is JsonObject { Count: > 0 });
                var expect = c!["expect"]!.AsObject();
                Require(plan.Count == 0 || plan[0].Expect.ContainsKey("search") == expect.ContainsKey("search"));
                foreach (var (key, value) in expect)
                    Require(key switch
                    {
                        "textIncludes" => Nonblank(value),
                        "structuredContent" => value is JsonObject { Count: > 0 },
                        "search" => expect.Count == 1 && value is JsonObject rule && ValidSearch(rule, true),
                        _ => false
                    });
                plan.Add(new(Text(c["tool"])!, c["arguments"]!.AsObject(), expect));
            }
            Require(plan.Select(c => c.Name).ToHashSet().SetEquals(allow));
            return plan;
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            throw new ArgumentException("Review the local case file and exact allowlist.");
        }
    }

    private static bool Schema(JsonNode? node, bool nested = false)
    {
        if (nested && Flag(node) != null) return true;
        if (node is not JsonObject shape) return false;
        foreach (var (key, value) in shape)
        {
            switch (key)
            {
                case "type":
                case "required":
                    var names = value is JsonArray array ? array.Select(Text).ToArray() :
                        key == "type" ? [Text(value)] : null;
                    if (names == null || names.Contains(null) || names.Distinct().Count() != names.Length) return false;
                    if (key == "type" && (names.Length == 0 || names.Any(t => t is not
                        ("integer" or "number" or "object" or "array" or "null" or "boolean" or "string")))) return false;
                    if (key == "required" && Flag(shape["additionalProperties"]) == false &&
                        !shape.ContainsKey("patternProperties") &&
                        names.Any(n => (shape["properties"] as JsonObject)?.ContainsKey(n!) != true)) return false;
                    break;
                case "items":
                case "additionalProperties":
                case "if":
                case "then":
                case "else":
                case "not":
                case "contains":
                case "propertyNames":
                case "unevaluatedProperties":
                    if (!Schema(value, true)) return false;
                    break;
                case "properties":
                case "$defs":
                case "definitions":
                case "patternProperties":
                case "dependentSchemas":
                    if (value is not JsonObject map || !map.All(p => Schema(p.Value, true))) return false;
                    break;
                case "allOf":
                case "anyOf":
                case "oneOf":
                case "prefixItems":
                    if (value is not JsonArray { Count: > 0 } list || !list.All(v => Schema(v, true))) return false;
                    break;
                case "$ref":
                case "format":
                case "pattern":
                case "title":
                case "description":
                    if (Text(value) == null) return false;
                    break;
                case "minimum":
                case "maximum":
                case "exclusiveMinimum":
                case "exclusiveMaximum":
                    if (Number(value) == null) return false;
                    break;
                case "minItems":
                case "maxItems":
                case "minLength":
                case "maxLength":
                case "minProperties":
                case "maxProperties":
                    if (Number(value) is not double n || n < 0 || n != Math.Truncate(n)) return false;
                    break;
                case "enum":
                    if (value is not JsonArray) return false;
                    break;
            }
        }
        return true;
    }

    // Functional cases use the same bounded schema engine as gateway inputs.
    private static bool Accepts(JsonNode? schema, JsonNode? value) =>
        schema is JsonObject s && GatewaySchema.Validate(s, value) is null;

    private static bool ValidPart(JsonObject part) => Text(part["type"]) switch
    {
        "text" => Text(part["text"]) != null,
        "image" or "audio" => Text(part["data"]) != null && Text(part["mimeType"]) != null,
        "resource_link" => Text(part["uri"]) != null && Text(part["name"]) != null,
        "resource" => part["resource"] is JsonObject r && Text(r["uri"]) != null &&
            (Text(r["text"]) != null || Text(r["blob"]) != null),
        _ => false
    };

    private static bool Matches(JsonObject result, JsonObject expect, bool modern)
    {
        if ((result.ContainsKey("isError") && Flag(result["isError"]) != false) || result.ContainsKey("error")
            || !Optional(result, "resultType", "complete") || result["content"] is not JsonArray parts
            || !modern && result.ContainsKey("structuredContent") && result["structuredContent"] is not JsonObject) return false;
        bool match = !expect.ContainsKey("textIncludes");
        foreach (var part in parts)
        {
            if (part is not JsonObject p || !ValidPart(p)) return false;
            if (Text(p["type"]) != "text") continue;
            if (Text(p["text"]) is not string text) return false;
            if (text.Contains(Text(expect["textIncludes"]) ?? "", StringComparison.Ordinal)) match = true;
        }
        return match && (!expect.ContainsKey("structuredContent") ||
            JsonNode.DeepEquals(expect["structuredContent"], result["structuredContent"]));
    }
}

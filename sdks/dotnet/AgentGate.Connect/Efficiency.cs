using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Content-free measurements of a single JSON fixture or tool response.</summary>
public sealed record EfficiencyReport(int Bytes, int EstimatedTokens, int RepeatedObjects, int RepeatedImageUrls,
    bool TextMirror, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? MaxBytes,
    bool OverBudget, IReadOnlyList<string> Recommendations);

/// <summary>Local JSON analysis and explicit compact projections.</summary>
public static class Efficiency
{
    /// <summary>Maximum supported fixture size in UTF-8 bytes.</summary>
    public const int Limit = 4 * 1024 * 1024;
    private const RegexOptions Flags = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking;
    private static readonly Regex ImageName = new(@"^(?:img|image|photo|thumbnail)s?(?:[_-]?(?:url|src)s?)?$", Flags);
    private static readonly Regex Suffix = new(@"\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$", Flags);

    /// <summary>Copy the selected fields of a public record into an independent JSON object.</summary>
    public static JsonObject PickFields(JsonObject value, params string[] fields)
    {
        var copy = new JsonObject();
        foreach (var k in fields)
            if (value.TryGetPropertyValue(k, out var item)) copy[k] = item?.DeepClone();
        return copy;
    }

    /// <summary>Use a compact projection once or pass through the existing result.</summary>
    public static T SelectResponse<T>(T value, string? mode, Func<T, T> compact) => mode switch
    {
        null or "full" => value,
        "compact" => compact(value),
        _ => throw new ArgumentException("Expected a full or compact response mode.")
    };

    private static int Measure(JsonNode? value)
    {
        int size = 0, remaining = 100000;
        void Charge(int bytes)
        {
            if (bytes < 0 || bytes > Limit - size) throw new ArgumentException("Tool response is too large.");
            size += bytes;
        }
        void Visit(JsonNode? node, int depth)
        {
            if (depth > 64 || --remaining < 0) throw new ArgumentException("Too many JSON values or levels.");
            if (node is JsonObject obj)
            {
                if (obj.Count > remaining) throw new ArgumentException("Too many JSON values.");
                Charge(2 + Math.Max(0, obj.Count - 1));
                foreach (var (key, item) in obj)
                {
                    if (key.Length > Limit) throw new ArgumentException("JSON key is too long.");
                    Charge(1 + Encoding.UTF8.GetByteCount(Arguments.StableStringify(key)));
                    Visit(item, depth + 1);
                }
            }
            else if (node is JsonArray array)
            {
                if (array.Count > remaining) throw new ArgumentException("Too many JSON values.");
                Charge(2 + Math.Max(0, array.Count - 1));
                foreach (var item in array) Visit(item, depth + 1);
            }
            else
            {
                if (node is JsonValue v && v.TryGetValue<string>(out var raw) && raw.Length > Limit)
                    throw new ArgumentException("JSON string is too long.");
                Charge(Encoding.UTF8.GetByteCount(Arguments.StableStringify(node)));
            }
        }
        Visit(value, 0);
        return size;
    }

    private static bool Mirror(JsonArray? content, JsonObject structured)
    {
        if (content == null) return false;
        int attempts = 0;
        var expected = Arguments.StableStringify(structured);
        foreach (var part in content.OfType<JsonObject>())
        {
            if (AgentGateway.Str(part["type"]) != "text" || AgentGateway.Str(part["text"]) is not { } text ||
                    !text.TrimStart().StartsWith('{')) continue;
            if (++attempts > 8) break;
            try
            {
                var parsed = JsonNode.Parse(text, documentOptions: new() { MaxDepth = 66 });
                if (parsed is JsonObject && Arguments.StableStringify(parsed) == expected) return true;
            }
            catch (Exception e) when (e is JsonException or ArgumentException or InvalidOperationException or FormatException)
            { /* Braces can be ordinary text. */ }
        }
        return false;
    }

    private sealed class Repetitions
    {
        private readonly Dictionary<string, int> ids = [];
        private readonly HashSet<string> images = [];
        public int RepeatedImages { get; private set; }

        public (int Id, int Count) Walk(JsonNode? value, bool image = false)
        {
            var buf = new StringBuilder();
            int count = 0;
            void Child(JsonNode? item, bool hint)
            {
                var (id, repeats) = Walk(item, hint);
                count += repeats;
                buf.Append(id).Append(',');
            }
            if (value is JsonObject obj)
            {
                buf.Append('{');
                foreach (var (k, item) in obj.OrderBy(kv => kv.Key, StringComparer.Ordinal))
                {
                    buf.Append(Arguments.StableStringify(k)).Append(':');
                    Child(item, ImageName.IsMatch(k) || image && k.ToLowerInvariant() is "src" or "url" or "href");
                }
                buf.Append('}');
            }
            else if (value is JsonArray list)
            {
                buf.Append('[');
                foreach (var item in list) Child(item, image);
                buf.Append(']');
            }
            else
            {
                if (AgentGateway.Str(value) is { } s && (s.StartsWith('/') ||
                    s.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || s.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
                    && (image || Suffix.IsMatch(s.Split('?', '#')[0])) && !images.Add(s)) RepeatedImages++;
                buf.Append(Arguments.StableStringify(value));
            }
            var key = buf.ToString();
            if (ids.TryGetValue(key, out var prior)) return (prior, value is JsonObject ? 1 : count);
            var fresh = ids.Count;
            ids[key] = fresh;
            return (fresh, count);
        }
    }

    /// <summary>Include envelope bytes. Count repeated records in structuredContent when available.</summary>
    public static EfficiencyReport AnalyzeToolResult(JsonNode? value, long? maxBytes = null)
    {
        if (maxBytes is < 0 or > 9007199254740991) throw new ArgumentOutOfRangeException(nameof(maxBytes));
        int size = Measure(value);
        if (value is JsonObject envelope && AgentGateway.Str(envelope["jsonrpc"]) == "2.0" && envelope.ContainsKey("result"))
            value = envelope["result"];
        var mirror = false;
        if (value is JsonObject result && result["structuredContent"] is JsonObject structured)
        {
            mirror = Mirror(result["content"] as JsonArray, structured);
            value = structured;
        }
        var repetitions = new Repetitions();
        var (_, objects) = repetitions.Walk(value);
        var over = size > maxBytes;
        var tips = new List<string>();
        if (over) tips.Add("Consider pagination or an opt-in compact response to meet the byte budget.");
        if (objects > 0) tips.Add("Return each repeated record once and use stable references where clients support them.");
        if (repetitions.RepeatedImages > 0) tips.Add("Consider moving repeated image URLs to a detail view.");
        if (mirror) tips.Add("The JSON text mirrors structured content. Keep compatibility copies in sync when simplifying the data.");
        return new(size, (size + 3) / 4, objects, repetitions.RepeatedImages, mirror, maxBytes, over, tips);
    }
}

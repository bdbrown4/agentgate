using System.Text;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private static bool SearchLabel(string? s, int limit) =>
        s is { Length: > 0 } && s.Length <= limit && s[0] != ' ' && s[^1] != ' ' &&
        !s.Any(ch => ch < 32 || ch is '\x7f' or '\ufffd') && Utf8.GetByteCount(s) <= limit;

    private static bool SearchField(JsonNode? node) =>
        Text(node) is { Length: > 0 and <= 64 } s && s is not ("constructor" or "prototype" or "__proto__") &&
        (char.IsAsciiLetter(s[0]) || s[0] == '_') && s.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');

    private static bool ValidSearch(JsonObject rule, bool local)
    {
        if (rule["expectedIds"] is not JsonArray { Count: <= 1000 } ids ||
            !ids.All(v => SearchLabel(Text(v), 256)) || ids.Select(Text).Distinct().Count() != ids.Count) return false;
        foreach (var (k, v) in rule)
        {
            bool valid = k switch
            {
                "allowExtra" => Flag(v) is bool extra && (!extra || ids.Count > 0),
                "maxFirstRank" => ids.Count > 0 && Number(v) is double n && n is >= 1 and <= 1000 && n == Math.Truncate(n),
                "expectedIds" => true,
                "itemsPath" or "idField" => local,
                "resultIds" or "query" => !local,
                _ => false
            };
            if (!valid) return false;
        }
        return local
            ? rule["itemsPath"] is JsonArray { Count: <= 8 } path && path.All(SearchField) && SearchField(rule["idField"])
            : SearchLabel(Text(rule["query"]), 512) && rule["resultIds"] is JsonArray { Count: <= 1000 } got &&
                got.All(v => SearchLabel(Text(v), 256));
    }

    private static JsonObject NewQuality(int count) => new()
    {
        ["planned"] = count,
        ["scored"] = 0,
        ["passed"] = 0,
        ["failed"] = 0,
        ["positiveCases"] = 0,
        ["negativeCases"] = 0,
        ["cases"] = new JsonArray(),
        ["counts"] = new JsonObject
        {
            ["empty"] = 0,
            ["missing"] = 0,
            ["unexpected"] = 0,
            ["negativeHit"] = 0,
            ["duplicate"] = 0,
            ["rank"] = 0
        }
    };

    private static List<string> ScoreSearch(JsonObject report, JsonObject rule, string[] results)
    {
        static int Add(JsonNode q, string field)
        {
            int n = q[field]!.GetValue<int>() + 1;
            q[field] = n;
            return n;
        }
        var expected = rule["expectedIds"]!.AsArray().Select(v => Text(v)!).ToHashSet(StringComparer.Ordinal);
        var found = results.ToHashSet(StringComparer.Ordinal);
        int matched = expected.Count(found.Contains);
        int unexpected = found.Count - matched, duplicates = results.Length - found.Count;
        int first = Array.FindIndex(results, expected.Contains) + 1;
        var issues = new List<string>();
        if (expected.Count == 0)
        {
            Add(report, "negativeCases");
            if (results.Length > 0) issues.Add("negativeHit");
        }
        else
        {
            Add(report, "positiveCases");
            if (results.Length == 0) issues.Add("empty");
            else if (matched < expected.Count) issues.Add("missing");
            if (unexpected > 0 && Flag(rule["allowExtra"]) != true) issues.Add("unexpected");
        }
        if (duplicates > 0) issues.Add("duplicate");
        if (first > Number(rule["maxFirstRank"])) issues.Add("rank");
        foreach (string issue in issues) Add(report["counts"]!, issue);
        Add(report, issues.Count == 0 ? "passed" : "failed");
        report["cases"]!.AsArray().Add(new JsonObject
        {
            ["index"] = Add(report, "scored"),
            ["expected"] = expected.Count,
            ["returned"] = results.Length,
            ["matched"] = matched,
            ["unexpected"] = unexpected,
            ["duplicates"] = duplicates,
            ["firstRank"] = first,
            ["issues"] = new JsonArray(issues.Select(s => (JsonNode?)s).ToArray())
        });
        return issues;
    }

    private static List<string>? ScoreLocalSearch(JsonObject report, JsonObject rule, JsonNode? items)
    {
        foreach (var part in rule["itemsPath"]!.AsArray()) items = (items as JsonObject)?[Text(part)!];
        if (items is not JsonArray { Count: <= 1000 } list) return null;
        var results = list.Select(item => Text((item as JsonObject)?[Text(rule["idField"])!])).ToArray();
        return results.All(s => SearchLabel(s, 256)) ? ScoreSearch(report, rule, results!) : null;
    }

    /// <summary>Score a UTF-8 JSON plan with up to 500 cases offline. Only indices and metrics leave the scorer.</summary>
    public static JsonObject AssessSearchQuality(ReadOnlySpan<byte> data)
    {
        try
        {
            Require(data.Length is > 0 and <= 1048576);
            _ = Utf8.GetCharCount(data);
            var plan = Parse(data) as JsonObject;
            Require(plan is { Count: 1 } && plan["cases"] is JsonArray { Count: > 0 and <= 500 } && Safe(plan));
            var cases = plan!["cases"]!.AsArray();
            var quality = NewQuality(cases.Count);
            foreach (var item in cases)
            {
                Require(item is JsonObject row && ValidSearch(row, false));
                ScoreSearch(quality, item!.AsObject(), item["resultIds"]!.AsArray().Select(v => Text(v)!).ToArray());
            }
            return quality;
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            throw new ArgumentException("Invalid search quality plan.");
        }
    }

    /// <summary>Read and score a local search plan up to 1 MiB. No tool calls or network requests.</summary>
    public static JsonObject ReadSearchQuality(string path)
    {
        try
        {
            Require(path.Length > 0 && !path.StartsWith("//", StringComparison.Ordinal) &&
                !path.StartsWith(@"\\", StringComparison.Ordinal) && !path.Contains("://", StringComparison.Ordinal)
                && !path.Any(c => c < 32));
            var file = new FileInfo(path);
            Require(file.Exists && file.Length is > 0 and <= 1048576 &&
                (file.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) == 0);
            using var stream = file.OpenRead();
            var data = new byte[file.Length + 1];
            int length = stream.ReadAtLeast(data, data.Length, throwOnEndOfStream: false);
            Require(length == data.Length - 1);
            return AssessSearchQuality(data.AsSpan(0, length));
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            throw new ArgumentException("Invalid search quality plan.");
        }
    }

    /// <summary>Render redacted case numbers and issues.</summary>
    public static string FormatSearchQuality(JsonNode q)
    {
        var lines = new StringBuilder($"Search quality  {q["passed"]} passed, {q["failed"]} failed, {q["scored"]}/{q["planned"]} scored");
        lines.AppendLine().Append($"Positive cases  {q["positiveCases"]}  Negative controls  {q["negativeCases"]}");
        foreach (var row in q["cases"]!.AsArray())
            if (row!["issues"] is JsonArray { Count: > 0 } issues)
                lines.AppendLine().Append($"Case {row["index"]}  {string.Join(", ", issues.Select(Text))}");
        return lines.ToString();
    }
}

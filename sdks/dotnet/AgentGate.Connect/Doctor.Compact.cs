using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private static readonly Regex CompactMention = new("""\b(?:responseMode\b[\s"'\x60:=]*(?:to\s+)?["'\x60]?\bcompact\b|compact\b["'\x60]?\s+(?:mode|responses?|results?|output|format|repl(?:y|ies))\b|(?:prefer|use|choose)\s+["'\x60]?compact\b["'\x60]?(?:\s+(?:for|when|unless|to|if)\b|[.,;!]|$))""",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking | RegexOptions.IgnoreCase);
    private static readonly Regex CompactClause = new(@"[;\r\n]|[.!?](?:\s|$)|,\s*(?:then|and|but)\b",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking | RegexOptions.IgnoreCase);
    private static readonly Regex CompactName = new(@"[A-Za-z_0-9.-]+", RegexOptions.NonBacktracking);

    private static bool OffersCompact(JsonObject tool)
    {
        if ((tool["inputSchema"] as JsonObject)?["properties"] is not JsonObject props ||
            props["responseMode"] is not JsonObject mode) return false;
        if (mode.ContainsKey("type") && Text(mode["type"]) != "string" && !Contains(mode["type"], "string")) return false;
        if (mode["enum"] is JsonArray choices) return Contains(choices, "compact") && Contains(choices, "full");
        foreach (var field in new[] { "oneOf", "anyOf" })
        {
            if (mode[field] is not JsonArray options) continue;
            var values = options.OfType<JsonObject>().Select(option => Text(option["const"]));
            if (values.Contains("compact") && values.Contains("full")) return true;
        }
        return false;
    }

    private static bool? CompactGuidance(Dictionary<string, JsonObject> tools, string instructions)
    {
        var eligible = tools.Where(kv => OffersCompact(kv.Value)).ToArray();
        if (eligible.Length == 0) return null;
        var missing = eligible.Where(kv => !CompactMention.IsMatch(Text(kv.Value["description"]) ?? ""))
            .Select(kv => kv.Key).ToHashSet(StringComparer.Ordinal);
        if (missing.Count == 0) return true;
        foreach (var clause in CompactClause.Split(instructions))
        {
            if (!CompactMention.IsMatch(clause)) continue;
            var named = false;
            foreach (Match word in CompactName.Matches(clause))
            {
                if (!tools.ContainsKey(word.Value)) continue;
                named = true;
                missing.Remove(word.Value);
            }
            if (missing.Count == 0 || (!named && eligible.Length == 1)) return true;
        }
        return false;
    }
}

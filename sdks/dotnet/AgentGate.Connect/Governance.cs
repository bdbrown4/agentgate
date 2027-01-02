using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>One process's event counts. No identifiers or raw events are retained.</summary>
public sealed class GovernanceCounter
{
    private readonly Lock sync = new();
    private readonly string started = Governance.Timestamp();
    private readonly Dictionary<string, long> counts = new()
    {
        ["request"] = 0,
        ["tool_call"] = 0,
        ["approval"] = 0,
        ["a2a_message"] = 0
    };
    private bool saturated;

    /// <summary>Supply as GatewayOptions.OnEvent.</summary>
    public void OnEvent(JsonObject item)
    {
        if (item["type"] is not JsonValue v || !v.TryGetValue<string>(out var key)) return;
        lock (sync)
        {
            if (!counts.TryGetValue(key, out var value)) return;
            if (value == 9_007_199_254_740_991L) saturated = true;
            else counts[key]++;
        }
    }

    /// <summary>Return an independent observation window.</summary>
    public JsonObject Snapshot()
    {
        lock (sync)
        {
            JsonObject copy = [];
            foreach (var (key, value) in counts) copy[key] = value;
            return new JsonObject
            {
                ["source"] = "onEvent",
                ["coverage"] = "single-worker",
                ["startedAt"] = started,
                ["endedAt"] = Governance.Timestamp(),
                ["saturated"] = saturated,
                ["counts"] = copy
            };
        }
    }
}

public sealed partial class AgentGateway
{
    private static string HashEvidence(string value) => "#" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    private static string PolicyId(string value) => Regex.IsMatch(value, @"\A[a-zA-Z0-9_.:*-]{1,200}\z", RegexOptions.NonBacktracking)
        ? value : HashEvidence(value);
    private static string PolicySet(IEnumerable<string> values) =>
        HashEvidence(Arguments.StableStringify(Strings(values.Distinct().Order(StringComparer.Ordinal))));
    private static JsonArray PolicyScopes(IEnumerable<string> values) => Strings(values.Distinct().Select(PolicyId));

    /// <summary>Capture a private report without invoking any verifier, handler, approval rule or state store.</summary>
    public JsonObject BuildGovernanceReport(string deployment, string release, JsonArray? declarations = null, JsonObject? activity = null)
    {
        if (options.Approvals is not (null or ApprovalGate) || options.RateLimit is not (null or RateLimiter) ||
            options.OAuth is not (null or OAuthServer)) throw new InvalidOperationException("Policy capture requires inspectable gateway services.");
        var a = (options.Approvals as ApprovalGate)?.ReviewOptions;
        var mode = a?.Required != null ? "dynamic" : a?.Require?.Contains("*") == true ? "all" :
            a?.Require?.Count > 0 ? "listed" : "none";
        JsonObject? approvals = a == null ? null : new()
        {
            ["require"] = mode,
            ["ttlMs"] = a.TtlMs,
            ["authenticateApprover"] = a.AuthenticateApprover != null,
            ["allowAnonymousDecisions"] = a.AllowAnonymousDecisions,
            ["separateRequester"] = a.SeparateRequester
        };
        JsonObject? quota = null;
        if (options.RateLimit is RateLimiter limiter)
        {
            var q = limiter.ReviewOptions;
            quota = new JsonObject { ["max"] = q.Max, ["windowMs"] = q.WindowMs, ["trustProxy"] = q.TrustProxy, ["storeConfigured"] = q.Shared };
        }
        JsonObject policy = new()
        {
            ["transport"] = new JsonObject
            {
                ["mcp"] = Enabled("mcp"),
                ["a2a"] = Enabled("a2a"),
                ["a2aScopes"] = PolicyScopes(options.A2A!.Scopes!),
                ["explicitToolPolicy"] = !options.AllowImplicitPolicy
            },
            ["authentication"] = new JsonObject
            {
                ["required"] = options.Required,
                ["staticKeys"] = keys.Count > 0,
                ["oauth"] = options.OAuth != null,
                ["verify"] = options.Verify != null,
                ["authenticators"] = options.Authenticators!.Length,
                ["oauthWildcardScope"] = options.OAuth is OAuthServer { WildcardScope: true }
            },
            ["browser"] = new JsonObject
            {
                ["corsWildcard"] = origins.Contains("*"),
                ["allowPrivateNetwork"] = options.AllowPrivateNetwork,
                ["originSet"] = PolicySet(options.Origins!),
                ["additionalMcpHosts"] = PolicySet(options.AllowedHosts!)
            },
            ["hooks"] = new JsonObject
            {
                ["audit"] = options.OnEvent != null,
                ["beforeToolCall"] = options.BeforeToolCall != null,
                ["afterToolCall"] = options.AfterToolCall != null
            },
            ["approvals"] = approvals,
            ["quota"] = quota,
        };
        JsonArray skillRows = [];
        foreach (var (id, owner, _) in skills.Registrations())
            skillRows.Add(new JsonObject { ["id"] = PolicyId(id), ["owner"] = PolicyId(owner) });
        policy["skills"] = skillRows;
        foreach (var (kind, registry) in entries)
        {
            JsonArray rows = [];
            foreach (var (key, owner, item) in registry.Registrations())
            {
                JsonObject row = new() { ["owner"] = PolicyId(owner), ["consistent"] = true, ["scopes"] = PolicyScopes(item.Scopes) };
                if (kind == "resources") row["id"] = HashEvidence(key);
                else row["name"] = PolicyId(key);
                if (kind == "tools")
                {
                    var tool = item.Info;
                    var title = Str(tool["title"]) ?? Str(tool["annotations"]?["title"]);
                    var required = Bool(tool["requiresApproval"]);
                    var guarded = required || mode == "all" || mode == "listed" && a!.Require!.Contains(key);
                    row["titleDigest"] = title == null ? null : HashEvidence(title);
                    row["readOnlyHint"] = tool["annotations"]?["readOnlyHint"]?.DeepClone();
                    row["access"] = item.Scopes.Length > 0 ? "scoped" : Bool(tool["public"]) ? "public" : "legacy";
                    row["requiresApproval"] = required;
                    row["approval"] = guarded ? "required" : mode == "dynamic" ? "conditional" : "none";
                }
                rows.Add(row);
            }
            policy[kind] = rows;
        }
        return Governance.Read(new JsonObject
        {
            ["schemaVersion"] = 1,
            ["kind"] = "agentgate-governance",
            ["source"] = "gateway",
            ["agentgate"] = Doctor.Version,
            ["deployment"] = deployment,
            ["release"] = release,
            ["capturedAt"] = Governance.Timestamp(),
            ["policy"] = policy,
            ["declarations"] = declarations?.DeepClone() ?? new JsonArray(),
            ["activity"] = activity?.DeepClone(),
            ["limitations"] = new JsonObject { ["dynamicRules"] = "unevaluated", ["events"] = "best-effort", ["businessEffects"] = "unverified" }
        });
    }
}

/// <summary>Offline private report validation, redacted summaries and deployment comparison.</summary>
public static class Governance
{
    private static readonly JsonObject Schema = LoadSchema();
    private static readonly (string Area, string Key)[] Collections = [
        ("tools","name"), ("prompts","name"), ("resources","id"), ("skills","id"), ("declarations","tool")
    ];
    internal static string Timestamp() => DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    private static FormatException Invalid() => new("Invalid AgentGate governance report.");
    private static JsonObject LoadSchema()
    {
        using var stream = typeof(Governance).Assembly.GetManifestResourceStream("AgentGate.Governance.schema.json")!;
        // GatewaySchema implements the JSON Schema end anchor directly.
        return JsonNode.Parse(stream)!.AsObject();
    }

    private static JsonArray Rows(JsonObject report, string area) =>
        (area == "declarations" ? report : report["policy"]!)[area]!.AsArray();
    private static void Sort(JsonArray list, string? key = null)
    {
        static string Key(JsonNode? v, string? k) => (string)(k == null ? v! : v![k]!)!;
        var copy = list.OrderBy(v => Key(v, key), StringComparer.Ordinal).ToArray();
        if (copy.Select(v => Key(v, key)).Distinct().Count() != copy.Length) throw Invalid();
        list.Clear();
        foreach (var node in copy) list.Add(node);
    }

    /// <summary>Return a normalized copy after strict schema, identity, policy and observation checks.</summary>
    public static JsonObject Read(JsonNode? input)
    {
        var r = input?.DeepClone() as JsonObject ?? throw Invalid();
        if (GatewaySchema.Validate(Schema, r, true) != null) throw Invalid();
        var p = r["policy"]!;
        var transport = p["transport"]!;
        Sort(transport["a2aScopes"]!.AsArray());
        foreach (var (area, key) in Collections)
        {
            var list = Rows(r, area);
            Sort(list, key);
            foreach (var row in list) if (row!["scopes"] is JsonArray scopes) Sort(scopes);
        }
        var tools = Rows(r, "tools");
        var names = tools.Select(row => (string)row!["name"]!).ToHashSet(StringComparer.Ordinal);
        if (Rows(r, "declarations").Any(row => !names.Contains((string)row!["tool"]!))) throw Invalid();
        var mode = (string?)p["approvals"]?["require"];
        foreach (var tool in tools)
        {
            var access = (string)tool!["access"]!;
            if ((access == "scoped") != (tool["scopes"]!.AsArray().Count > 0) ||
                (bool)tool["consistent"]! && (bool)transport["explicitToolPolicy"]! && access == "legacy") throw Invalid();
            var approval = (string)tool["approval"]!;
            var valid = (bool)tool["requiresApproval"]! || mode == "all"
                ? mode != null && approval == "required" : mode switch
                {
                    "dynamic" => approval == "conditional",
                    "listed" => approval != "conditional",
                    _ => approval == "none"
                };
            if (!valid) throw Invalid();
        }
        if (r["activity"] is JsonObject window &&
            string.CompareOrdinal((string)window["startedAt"]!, (string)window["endedAt"]!) > 0) throw Invalid();
        return r;
    }

    private static int Inconsistent(JsonObject r) => new[] { "tools", "prompts", "resources" }.Sum(area =>
        Rows(r, area).Count(v => !(bool)v!["consistent"]!));

    /// <summary>Aggregate counts without tool or deployment identifiers.</summary>
    public static JsonObject Summary(JsonNode? evidence)
    {
        var report = Read(evidence);
        var p = report["policy"]!;
        var tools = Rows(report, "tools");
        var n = Inconsistent(report);
        int Count(string key, string target) => tools.Count(row => (string)row![key]! == target);
        JsonObject Group(string area) => new()
        {
            ["total"] = Rows(report, area).Count,
            ["scoped"] = Rows(report, area).Count(row => row!["scopes"]!.AsArray().Count > 0)
        };
        return new JsonObject
        {
            ["schemaVersion"] = 1,
            ["kind"] = "agentgate-governance-summary",
            ["ok"] = n == 0,
            ["inconsistent"] = n,
            ["tools"] = new JsonObject
            {
                ["total"] = tools.Count,
                ["public"] = Count("access", "public"),
                ["scoped"] = Count("access", "scoped"),
                ["legacy"] = Count("access", "legacy"),
                ["approvalRequired"] = Count("approval", "required"),
                ["conditional"] = Count("approval", "conditional")
            },
            ["prompts"] = Group("prompts"),
            ["resources"] = Group("resources"),
            ["skills"] = Rows(report, "skills").Count,
            ["authenticationRequired"] = p["authentication"]!["required"]!.DeepClone(),
            ["explicitToolPolicy"] = p["transport"]!["explicitToolPolicy"]!.DeepClone(),
            ["quota"] = p["quota"] != null,
            ["declarations"] = Rows(report, "declarations").Count,
            ["activity"] = report["activity"]?.DeepClone(),
            ["limitations"] = report["limitations"]!.DeepClone()
        };
    }

    /// <summary>Compare one deployment. Report only which fields changed and how often.</summary>
    public static JsonObject Compare(JsonNode? approved, JsonNode? candidate)
    {
        var a = Read(approved);
        var b = Read(candidate);
        if (!JsonNode.DeepEquals(a["deployment"], b["deployment"])) throw Invalid();
        OrderedDictionary<(string Area, string Field), int> counts = [];
        void Add(string area, string key, int count = 1) =>
            counts[(area, key)] = counts.TryGetValue((area, key), out var old) ? old + count : count;
        void Fields(string area, JsonNode? x, JsonNode? y)
        {
            if (x == null || y == null)
            {
                if (x != y) Add(area, "configured");
                return;
            }
            foreach (var field in Schema["$defs"]![area]!["required"]!.AsArray())
            {
                var key = (string)field!;
                if (!JsonNode.DeepEquals(x[key], y[key])) Add(area, key);
            }
        }
        foreach (var area in new[] { "transport", "authentication", "browser", "approvals", "quota", "hooks" })
            Fields(area, a["policy"]![area], b["policy"]![area]);
        foreach (var (area, key) in Collections)
        {
            var next = Rows(b, area).ToDictionary(row => (string)row![key]!, StringComparer.Ordinal);
            foreach (var row in Rows(a, area))
            {
                if (next.Remove((string)row![key]!, out var value)) Fields(area, row, value);
                else Add(area, "removed");
            }
            if (next.Count > 0) Add(area, "added", next.Count);
        }
        var n = Inconsistent(a) + Inconsistent(b);
        JsonArray changes = [];
        foreach (var ((area, field), count) in counts)
            changes.Add(new JsonObject { ["area"] = area, ["field"] = field, ["count"] = count });
        return new JsonObject
        {
            ["schemaVersion"] = 1,
            ["kind"] = "agentgate-governance-diff",
            ["ok"] = n == 0 && changes.Count == 0,
            ["inconsistent"] = n,
            ["changes"] = changes
        };
    }
}

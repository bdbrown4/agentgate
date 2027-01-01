using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using static AgentGate.Connect.Federation;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

/// <summary>Private deployment identifier and operator-supplied metadata keyed by protocol:namespace.</summary>
public sealed record FederationReview(string Deployment, JsonObject? Metadata = null);

/// <summary>Single-start recorder for private federation evidence. Observations do not authorize access.</summary>
public sealed class FederationInventory
{
    internal readonly object Sync = new();
    private readonly string deployment;
    private readonly Dictionary<string, JsonObject> metadata = [];
    private JsonObject? plan, report;
    private const string SourceKey = @"^(mcp|a2a):[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}\z";
    private const string Fingerprint = @"^sha256:[0-9a-f]{64}\z";
    internal static string Stamp() => DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    private static string Label(string? s)
    {
        Check(s != null && Regex.IsMatch(s, @"^[A-Za-z0-9][a-zA-Z0-9 _.:#-]{0,95}\z"));
        return s;
    }
    internal static string Hash(string s) => "sha256:" + AgentGateway.Digest(s);
    private static string Handle(string s) => Regex.IsMatch(s, @"^[a-zA-Z0-9_.:-]{1,160}\z") ? s : "#" + Hash(s);
    private static JsonArray ScopeSet(string[]? values) => Strings((values ?? []).Select(Handle).Distinct().Order(StringComparer.Ordinal));
    private static JsonObject Review(JsonObject raw)
    {
        var credential = raw.ContainsKey("credentialStatus") ? Str(raw["credentialStatus"]) : "unknown";
        var state = raw.ContainsKey("reviewStatus") ? Str(raw["reviewStatus"]) : "unknown";
        Check(credential is "active" or "revoked" or "not-applicable" or "unknown");
        Check(state is "approved" or "pending" or "retired" or "unknown");
        JsonObject result = new() { ["credentialStatus"] = credential, ["reviewStatus"] = state };
        foreach (var k in new[] { "owner", "reviewRef", "dataClass" }) if (raw.ContainsKey(k)) result[k] = Label(Str(raw[k]));
        foreach (var k in new[] { "reviewedAt", "expiresAt" }) if (raw.ContainsKey(k))
        {
            var input = Str(raw[k]) ?? "";
            Check(Regex.IsMatch(input, @"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z\z"));
            var time = DateTimeOffset.Parse(input, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal);
            result[k] = time.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
        }
        return result;
    }
    /// <summary>Validate labels before observing a startup.</summary>
    public FederationInventory(FederationReview review)
    {
        deployment = Label(review.Deployment);
        foreach (var (key, value) in review.Metadata ?? new())
        {
            Check(Regex.IsMatch(key, SourceKey));
            metadata.Add(key, Review(value as JsonObject ?? throw Invalid()));
        }
    }

    private static JsonObject Operation(Peer p, string key, GatewayOptions options)
    {
        var name = p.Prefix + key;
        JsonObject result = new() { ["remoteName"] = Handle(key), ["localName"] = Handle(name) };
        if (p.Spec is FederatedA2A a)
        {
            result["access"] = a.Public ? "public" : "scoped";
            result["scopes"] = ScopeSet(a.Scopes);
            result["approval"] = "not-applicable";
            return result;
        }
        var tool = ((FederatedMcp)p.Spec).Tools[key];
        var policy = (options.Approvals as ApprovalGate)?.ReviewOptions;
        result["access"] = tool.Public ? "public" : "scoped";
        result["scopes"] = ScopeSet(tool.Scopes);
        result["approval"] = tool.RequiresApproval || policy?.Require?.Any(v => v == "*" || v == name) == true ? "required" :
            policy?.Required != null || policy == null && options.Approvals != null ? "conditional" : "not-required";
        if (tool.Annotations != null)
        {
            var hints = tool.Annotations.DeepClone().AsObject();
            if (hints.Remove("title", out var title)) result["titleFingerprint"] = Hash(Str(title)!);
            result["annotations"] = hints;
        }
        return result;
    }
    internal void Begin(GatewayOptions o, Peer[] sources)
    {
        lock (Sync)
        {
            Check(report == null);
            JsonArray rows = [];
            foreach (var s in sources)
            {
                var c = s.Policy;
                var keys = s.Spec is FederatedMcp m ? m.Tools.Keys : ((FederatedA2A)s.Spec).Skills;
                var row = new JsonObject
                {
                    ["protocol"] = s.Protocol,
                    ["namespace"] = s.Spec.Namespace,
                    ["status"] = "configured",
                    ["metadata"] = metadata.GetValueOrDefault(s.Protocol + ":" + s.Spec.Namespace)?.DeepClone() ?? Review(new()),
                    ["configuredProtocol"] = s.Version,
                    ["observedProtocol"] = null,
                    ["protocolEvidence"] = "unknown",
                    ["reportedVersion"] = null,
                    ["destinationFingerprint"] = Hash(Doctor.Canonical(new JsonArray(s.Url.AbsoluteUri, s.Card?.AbsoluteUri), "data")),
                    ["contractFingerprint"] = null,
                    ["transport"] = c.AllowedOrigins != null ? "restricted-https" : s.Spec.Send != null ? "custom" : "default",
                    ["switchMode"] = c.Check != null ? "dynamic" : c.Enabled.HasValue ? c.Enabled.Value ? "enabled" : "disabled" : "unconfigured",
                    ["serviceHeaders"] = s.Spec.Headers != null,
                    ["authenticationRequired"] = o.Required,
                    ["gatewayScopes"] = ScopeSet(s.Protocol == "a2a" ? o.A2A?.Scopes : null),
                    ["lastSwitch"] = null,
                    ["lastExchange"] = null,
                    ["operations"] = new JsonArray(keys.Order(StringComparer.Ordinal).Select(k => (JsonNode)Operation(s, k, o)).ToArray())
                };
                rows.Add(row); s.Inventory = this; s.Record = row;
            }
            report = new JsonObject
            {
                ["kind"] = "agentgate-federation-inventory",
                ["schemaVersion"] = 1,
                ["agentgate"] = AgentGateway.SdkVersion,
                ["deployment"] = deployment,
                ["capturedAt"] = Stamp(),
                ["status"] = "initializing",
                ["sources"] = rows
            };
            plan = report.DeepClone().AsObject(); plan["status"] = "planned";
        }
    }
    internal void Finish(string status)
    {
        lock (Sync)
        {
            report!["status"] = status;
            foreach (var row in report["sources"]!.AsArray().OfType<JsonObject>())
                if (Str(row["status"]) == "configured") row["status"] = status switch
                {
                    "ready" => "imported",
                    "disabled" => "disabled",
                    _ => "not-imported"
                };
        }
    }
    /// <summary>Detached validated selection before the switch or network executes.</summary>
    public JsonObject Plan() { lock (Sync) return plan?.DeepClone().AsObject() ?? throw Invalid(); }
    /// <summary>Detached private report including the most recent observations.</summary>
    public JsonObject Snapshot() { lock (Sync) return report?.DeepClone().AsObject() ?? throw Invalid(); }
    /// <summary>Aggregate counts without destinations, names or headers.</summary>
    public JsonObject Summary()
    {
        var r = Snapshot();
        var statuses = r["sources"]!.AsArray().Select(v => Str(v!["status"])).ToArray();
        JsonObject summary = new() { ["status"] = Str(r["status"]), ["configured"] = statuses.Length };
        foreach (var k in new[] { "disabled", "imported", "failed" }) summary[k] = statuses.Count(v => v == k);
        return summary;
    }
    private static Dictionary<string, JsonObject> Ops(JsonObject? row)
    {
        var ops = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        if (row == null) return ops;
        foreach (var v in row["operations"] as JsonArray ?? throw Invalid())
            ops.Add(Str(v?["localName"]) ?? throw Invalid(), v!.AsObject());
        Check(ops.Count > 0);
        return ops;
    }
    private static Dictionary<string, JsonObject> Index(JsonObject r, out bool partial)
    {
        var status = Str(r["status"]);
        Check(Str(r["kind"]) == "agentgate-federation-inventory" && (int?)r["schemaVersion"] == 1
            && status is "planned" or "ready" or "failed" or "disabled" or "initializing");
        Label(Str(r["deployment"]));
        var rows = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        partial = status is not ("planned" or "ready");
        foreach (var v in r["sources"] as JsonArray ?? throw Invalid())
        {
            var s = v as JsonObject ?? throw Invalid();
            var key = Str(s["protocol"]) + ":" + Str(s["namespace"]);
            Check(Regex.IsMatch(key, SourceKey) && Regex.IsMatch(Str(s["destinationFingerprint"]) ?? "", Fingerprint));
            _ = Ops(s);
            rows.Add(key, s);
            partial |= status == "planned" ? Str(s["status"]) != "configured" :
                Str(s["status"]) != "imported" || !Regex.IsMatch(Str(s["contractFingerprint"]) ?? "", Fingerprint);
        }
        return rows;
    }
    /// <summary>Diff one deployment. Operator metadata alone does not trigger review.</summary>
    public static JsonObject Compare(JsonObject approved, JsonObject candidate)
    {
        var a = Index(approved, out var left);
        var b = Index(candidate, out var right);
        Check(Str(approved["deployment"]) == Str(candidate["deployment"]));
        var plans = Str(approved["status"]) == "planned" || Str(candidate["status"]) == "planned";
        var changes = new JsonArray();
        var review = left || right;
        foreach (var k in a.Keys.Union(b.Keys).Order(StringComparer.Ordinal))
        {
            var x = a.GetValueOrDefault(k); var y = b.GetValueOrDefault(k);
            var prev = Ops(x); var next = Ops(y);
            var removed = prev.Keys.Except(next.Keys).Order(StringComparer.Ordinal).ToArray();
            var added = next.Keys.Except(prev.Keys).Order(StringComparer.Ordinal).ToArray();
            List<string> fields = [];
            void Mark(string name) { if (!fields.Contains(name)) fields.Add(name); if (name != "metadata") review = true; }
            void Diff(string name, JsonObject before, JsonObject after, params string[] keys)
            {
                if (keys.Any(prop => !JsonNode.DeepEquals(before[prop], after[prop]))) Mark(name);
            }
            if (x == null || y == null) Mark(x == null ? "added" : "removed");
            else
            {
                Diff("destination", x, y, "destinationFingerprint");
                if (added.Length + removed.Length > 0) Mark("selection");
                Diff("access", x, y, "authenticationRequired", "gatewayScopes");
                foreach (var name in prev.Keys.Intersect(next.Keys).Order(StringComparer.Ordinal))
                {
                    var old = prev[name]; var current = next[name];
                    Diff("selection", old, current, "remoteName"); Diff("access", old, current, "access", "scopes");
                    Diff("approval", old, current, "approval"); Diff("annotations", old, current, "annotations", "titleFingerprint");
                }
                Diff("transport", x, y, "transport", "serviceHeaders");
                Diff("switch", x, y, "switchMode"); Diff("protocol", x, y, "configuredProtocol");
                if (!plans)
                {
                    Diff("availability", x, y, "status"); Diff("protocol", x, y, "observedProtocol", "protocolEvidence");
                    Diff("contract", x, y, "contractFingerprint"); Diff("version", x, y, "reportedVersion");
                }
                Diff("metadata", x, y, "metadata");
            }
            if (fields.Count > 0)
                changes.Add(new JsonObject
                {
                    ["protocol"] = Str((x ?? y)!["protocol"]),
                    ["namespace"] = Str((x ?? y)!["namespace"]),
                    ["fields"] = Strings(fields),
                    ["addedOperations"] = Strings(added),
                    ["removedOperations"] = Strings(removed)
                });
        }
        return new() { ["coverage"] = plans ? "plan" : "imports", ["incomplete"] = left || right, ["reviewRequired"] = review, ["changes"] = changes };
    }
}

public static partial class Federation
{
    internal sealed partial class Peer
    {
        internal void VersionSeen(string? version, string? product, bool negotiated = false) => Update(r =>
        {
            if (version != null && Regex.IsMatch(version, @"^[0-9][0-9.-]{0,23}\z"))
            {
                r["observedProtocol"] = version;
                r["protocolEvidence"] = negotiated ? "negotiated" : "advertised";
            }
            if (product is { Length: <= 64 } && Regex.IsMatch(product, @"^v?[0-9]+(\.[0-9]+){0,3}([-+][a-zA-Z0-9_.+-]+)?\z"))
                r["reportedVersion"] = product;
        });
        internal void Contracts(IEnumerable<JsonObject> descriptors)
        {
            if (Inventory == null) return;
            try
            {
                var parts = descriptors.Select(d =>
                {
                    JsonArray a = d["inputSchema"] != null ?
                        new JsonArray(Str(d["name"]), Str(d["title"]), Str(d["description"]), Doctor.Canonical(d["inputSchema"], "schema"),
                            d["outputSchema"] != null ? Doctor.Canonical(d["outputSchema"], "schema") : null) :
                        new JsonArray(Str(d["id"]), Str(d["name"]), Str(d["description"]), d["tags"]?.DeepClone());
                    return Doctor.Canonical(a, "data");
                }).Order(StringComparer.Ordinal);
                var hash = FederationInventory.Hash(Doctor.Canonical(Strings(parts), "data"));
                Update(r => r["contractFingerprint"] = hash);
            }
            catch (BaselineException) { Update(r => r["contractFingerprint"] = null); }
        }
    }
}

using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Identify the caller profile. Supply one header and an explicit endpoint for authenticated capture.</summary>
public sealed record BaselineOptions(string Profile, string? Endpoint = null, IReadOnlyDictionary<string, string>? Headers = null);

/// <summary>A redacted reason why the MCP contract could not be captured.</summary>
public sealed class BaselineException(string message, string status = "inconclusive") : Exception(message)
{
    /// <summary>Either blocked or inconclusive.</summary>
    public string Status { get; } = status;
}

public sealed partial class Doctor
{
    private sealed class Evidence(string? pin, string card)
    {
        public string? Pin { get; } = pin;
        public string Card { get; } = card;
        public string? Blocked { get; set; }
        public JsonObject Info { get; set; } = [];
        public List<JsonObject>? Tools { get; set; }
    }

    private static readonly string[] Hints = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
    private const string ReleasePattern = @"\A[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}\z";
    private const string ProfilePattern = @"\A[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\z";
    private const string DigestPattern = @"\Asha256:[a-f0-9]{64}\z";

    private static void CheckContract(bool ok, string message = "invalid or unsupported baseline")
    {
        if (!ok) throw new BaselineException(message);
    }

    private static Uri Fixed(string? value)
    {
        var u = Resolve(null, value);
        CheckContract(u != null && u.Port != 0 && (u.Scheme == "https" || u.Host is "localhost" or "127.0.0.1" or "[::1]") &&
            Regex.IsMatch(u.AbsolutePath, @"\A[a-zA-Z0-9._~/-]+\z") && !u.AbsolutePath.Contains("//") &&
            (value == u.AbsoluteUri || value == u.GetLeftPart(UriPartial.Authority)),
            "expected a fixed HTTPS or loopback HTTP URL without credentials, query or fragment");
        return u!;
    }

    // JSON.stringify emits non-ASCII characters directly. Ordinal comparison
    // sorts UTF-16 code units, including supplementary characters, like JS.
    private static string Quoted(string text)
    {
        var b = new StringBuilder("\"");
        foreach (var c in text)
        {
            if (c is '"' or '\\') b.Append('\\').Append(c);
            else if (c < ' ') b.Append(c switch
            {
                '\b' => "\\b",
                '\t' => "\\t",
                '\n' => "\\n",
                '\r' => "\\r",
                '\f' => "\\f",
                _ => "\\u" + ((int)c).ToString("x4", CultureInfo.InvariantCulture)
            });
            else b.Append(c);
        }
        return b.Append('"').ToString();
    }

    private static string NumberText(double n)
    {
        CheckContract(double.IsFinite(n));
        if (n == 0) return "0";
        var raw = n.ToString("R", CultureInfo.InvariantCulture);
        int e = raw.IndexOf('E');
        if (e == -1) return raw;
        var exponent = int.Parse(raw[(e + 1)..], CultureInfo.InvariantCulture);
        var mantissa = raw[..e];
        if (exponent is < -6 or >= 21)
            return mantissa + "e" + (exponent >= 0 ? "+" : "") + exponent.ToString(CultureInfo.InvariantCulture);
        var digits = mantissa.TrimStart('-').Replace(".", "");
        var result = exponent < 0 ? "0." + new string('0', -1 - exponent) + digits :
            exponent + 1 < digits.Length ? digits.Insert(exponent + 1, ".") : digits.PadRight(exponent + 1, '0');
        return n < 0 ? "-" + result : result;
    }

    internal static string Canonical(JsonNode? value, string context, int depth = 0, bool exactNumbers = false)
    {
        CheckContract(depth <= 128);
        if (value is JsonObject map)
            return "{" + string.Join(',', map.OrderBy(p => p.Key, StringComparer.Ordinal).Select(p =>
                Quoted(p.Key) + ":" + Canonical(p.Value, ContractContext(context, p.Key), depth + 1, exactNumbers))) + "}";
        if (value is JsonArray list)
        {
            var mode = context is "schema" or "schemas" ? "schema" : "data";
            var parts = list.Select(v => Canonical(v, mode, depth + 1, exactNumbers));
            if (context is "schemas" or "values") parts = parts.Order(StringComparer.Ordinal);
            return "[" + string.Join(',', parts) + "]";
        }
        if (value == null) return "null";
        if (Text(value) is string s) return Quoted(s);
        if (exactNumbers && JsonNumber.Read(value, out var number)) return number.Key;
        return value.GetValueKind() == JsonValueKind.Number ? NumberText(double.Parse(value.ToJsonString(), System.Globalization.CultureInfo.InvariantCulture)) : value.ToJsonString();
    }

    private static string Digest(JsonNode? value, string context = "data") =>
        "sha256:" + Convert.ToHexStringLower(SHA256.HashData(Utf8.GetBytes(Canonical(value, context))));

    private static string? TextDigest(JsonObject doc, string key)
    {
        if (!doc.TryGetPropertyValue(key, out var v)) return null;
        CheckContract(Text(v) != null, "invalid text in the advertised contract");
        return Digest(v);
    }

    private static JsonObject Fingerprint(JsonObject tool)
    {
        JsonObject? annotations = null;
        if (tool["annotations"] is JsonObject hints)
        {
            annotations = [];
            var rest = hints.DeepClone().AsObject();
            foreach (var key in Hints)
            {
                annotations[key] = hints[key]?.DeepClone();
                rest.Remove(key);
            }
            annotations["other"] = Digest(rest);
        }
        return new JsonObject
        {
            ["name"] = Text(tool["name"]),
            ["inputSchema"] = Digest(tool["inputSchema"], "schema"),
            ["outputSchema"] = tool.ContainsKey("outputSchema") ? Digest(tool["outputSchema"], "schema") : null,
            ["title"] = TextDigest(tool, "title"),
            ["description"] = TextDigest(tool, "description"),
            ["annotations"] = annotations
        };
    }

    private static void ValidateBaseline(JsonObject v)
    {
        static bool Match(JsonNode? value, string regex) => Text(value) is string s && Regex.IsMatch(s, regex, RegexOptions.NonBacktracking);
        static bool Fields(JsonObject value, string names)
        {
            var keys = names.Split(' ');
            return keys.Length == value.Count && keys.All(value.ContainsKey);
        }
        CheckContract(Fields(v, "kind schemaVersion normalizationVersion agentgate siteUrl endpoint profile auth serverName serverVersion registryVersion protocolVersion instructions tools")
            && Text(v["kind"]) == "agentgate-baseline" && v["schemaVersion"]?.GetValue<int>() == 1 &&
            v["normalizationVersion"]?.GetValue<int>() == 1 && Match(v["agentgate"], ReleasePattern) &&
            Match(v["profile"], ProfilePattern) && Text(v["auth"]) is "anonymous" or "authorization" or "x-api-key" &&
            (v["serverName"] == null || Match(v["serverName"], @"\A[a-zA-Z0-9_.@/ -]{1,200}\z")) &&
            (v["serverVersion"] == null || Match(v["serverVersion"], ReleasePattern)) &&
            v["registryVersion"] == null && Match(v["protocolVersion"], ReleasePattern) &&
            (v["instructions"] == null || Match(v["instructions"], DigestPattern)));
        var site = Fixed(Text(v["siteUrl"]));
        var endpoint = Fixed(Text(v["endpoint"]));
        CheckContract(site.AbsoluteUri == Text(v["siteUrl"]) && endpoint.AbsoluteUri == Text(v["endpoint"]) &&
            Same(endpoint, site) && v["tools"] is JsonArray { Count: <= 4096 });
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in v["tools"]!.AsArray())
        {
            var tool = entry!.AsObject();
            CheckContract(Fields(tool, "name inputSchema outputSchema title description annotations") &&
                Match(tool["name"], @"\A[a-zA-Z0-9._-]{1,128}\z") && names.Add(Text(tool["name"])!) &&
                Match(tool["inputSchema"], DigestPattern));
            foreach (var key in new[] { "description", "title", "outputSchema" })
                CheckContract(tool[key] == null || Match(tool[key], DigestPattern));
            if (tool["annotations"] == null) continue;
            var a = tool["annotations"]!.AsObject();
            CheckContract(Fields(a, "readOnlyHint destructiveHint idempotentHint openWorldHint other") &&
                Match(a["other"], DigestPattern) && Hints.All(k => a[k] == null ||
                    a[k]!.GetValueKind() is JsonValueKind.True or JsonValueKind.False));
        }
    }

    private static void SafeLabels(IEnumerable<string?> values, string? credential)
    {
        if (!string.IsNullOrEmpty(credential))
            CheckContract(!values.Any(s => s != null && (s == credential || credential.Length >= 4 && s.Contains(credential, StringComparison.Ordinal))),
                "credential material in an identifier");
    }

    private async Task<JsonObject> Collect(string url, BaselineOptions opts, JsonObject? approved, CancellationToken cancel)
    {
        var site = Fixed(url);
        var pin = opts.Endpoint != null ? Fixed(opts.Endpoint) : null;
        var auth = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var kind = "anonymous";
        string? secret = null;
        CheckContract(Regex.IsMatch(opts.Profile, ProfilePattern) && expected.Length == 0, "expected a short caller profile");
        if (opts.Headers != null)
        {
            CheckContract(opts.Headers.Count == 1, "expected exactly one credential header");
            var (name, value) = opts.Headers.Single();
            kind = name.ToLowerInvariant();
            CheckContract(kind is "authorization" or "x-api-key" && !string.IsNullOrWhiteSpace(value) && value.All(c => c is >= ' ' and <= '~'));
            auth[kind] = value.Trim();
            secret = kind == "authorization" ? Regex.Replace(auth[kind], "^[^ ]+ +", "") : auth[kind];
        }
        if (approved != null)
        {
            ValidateBaseline(approved);
            CheckContract(Text(approved["profile"]) == opts.Profile && Text(approved["auth"]) == kind, "caller profile or credential type differs");
            CheckContract(Text(approved["siteUrl"]) == site.AbsoluteUri, "site or base path differs");
            CheckContract(pin == null || pin.AbsoluteUri == Text(approved["endpoint"]), "endpoint pin conflicts with baseline");
            pin = Fixed(Text(approved["endpoint"]));
            SafeLabels(approved["tools"]!.AsArray().Select(t => Text(t!["name"])), secret);
        }
        CheckContract(pin == null || Same(site, pin), "endpoint must be on the site origin");
        CheckContract(secret == null || pin != null, "credentialed capture requires an explicit endpoint");
        SafeLabels([site.AbsoluteUri, pin?.AbsoluteUri, opts.Profile], secret);
        var evidence = new Evidence(pin?.AbsoluteUri, site.AbsoluteUri.TrimEnd('/') + CardPath);
        using var h = new Site(site, timeout, auth) { Contract = evidence };
        using var stop = Deadline(cancel);
        var report = new DoctorReport("http");
        await InspectSite(report, h, new(), stop.Token);
        if (evidence.Blocked != null || pin != null && h.Endpoint != null && h.Endpoint.AbsoluteUri != pin.AbsoluteUri)
            throw new BaselineException(evidence.Blocked ?? "MCP endpoint changed", "blocked");
        CheckContract(report.Handshake != null && !report.Incomplete && h.Endpoint != null && evidence.Tools != null &&
            report.Checks.Any(c => c.Id == "mcp.tools-list" && c.Status is "pass" or "warn"), "incomplete MCP evidence");
        if (!report.Ok) throw new BaselineException("Doctor checks failed. Run Doctor to review the findings.", "blocked");
        var server = (evidence.Info["serverInfo"] ?? evidence.Info["_meta"]?["io.modelcontextprotocol/serverInfo"]) as JsonObject;
        var tools = new JsonArray();
        foreach (var tool in evidence.Tools!.OrderBy(t => Text(t["name"]), StringComparer.Ordinal)) tools.Add(Fingerprint(tool));
        var result = new JsonObject
        {
            ["kind"] = "agentgate-baseline",
            ["schemaVersion"] = 1,
            ["normalizationVersion"] = 1,
            ["agentgate"] = Version,
            ["siteUrl"] = site.AbsoluteUri,
            ["endpoint"] = h.Endpoint!.AbsoluteUri,
            ["profile"] = opts.Profile,
            ["auth"] = kind,
            ["serverName"] = Text(server?["name"]),
            ["serverVersion"] = Text(server?["version"]),
            ["registryVersion"] = null,
            ["protocolVersion"] = h.Protocol,
            ["instructions"] = TextDigest(evidence.Info, "instructions"),
            ["tools"] = tools
        };
        ValidateBaseline(result);
        var labels = tools.Select(t => Text(t!["name"])).Append(Text(result["serverName"]))
            .Append(Text(result["serverVersion"])).Append(h.Protocol).ToArray();
        SafeLabels(labels, secret);
        SafeLabels(labels, h.Session);
        return result;
    }

    /// <summary>Capture a candidate. This method never writes a file or invokes a tool.</summary>
    public async Task<JsonObject> CaptureBaselineAsync(string url, BaselineOptions options, CancellationToken cancellationToken = default)
    {
        try { return await Collect(url, options, null, cancellationToken); }
        catch (BaselineException) { throw; }
        catch (Exception e) when (e is not OutOfMemoryException) { throw new BaselineException("could not collect a valid MCP contract"); }
    }

    private static JsonArray Differences(JsonObject before, JsonObject after)
    {
        var changes = new JsonArray();
        static Dictionary<string, JsonObject> Index(JsonObject value) => value["tools"]!.AsArray().OfType<JsonObject>()
            .ToDictionary(t => Text(t["name"])!, StringComparer.Ordinal);
        var left = Index(before);
        var right = Index(after);
        foreach (var key in new[] { "serverVersion", "instructions" })
            if (!JsonNode.DeepEquals(before[key], after[key])) changes.Add(new JsonObject { ["field"] = key });
        foreach (var name in left.Keys.Union(right.Keys).Order(StringComparer.Ordinal))
        {
            if (!left.TryGetValue(name, out var a) || !right.TryGetValue(name, out var b))
            {
                changes.Add(new JsonObject { ["tool"] = name, ["field"] = a == null ? "added" : "removed" });
                continue;
            }
            foreach (var key in new[] { "title", "description", "inputSchema", "outputSchema" })
                if (!JsonNode.DeepEquals(a[key], b[key])) changes.Add(new JsonObject { ["tool"] = name, ["field"] = key });
            if (!JsonNode.DeepEquals(a["annotations"]?["other"], b["annotations"]?["other"]))
                changes.Add(new JsonObject { ["tool"] = name, ["field"] = "annotations" });
            foreach (var key in Hints)
            {
                var x = a["annotations"]?[key];
                var y = b["annotations"]?[key];
                if (!JsonNode.DeepEquals(x, y))
                    changes.Add(new JsonObject
                    {
                        ["tool"] = name,
                        ["field"] = "annotations." + key,
                        ["before"] = x?.DeepClone(),
                        ["after"] = y?.DeepClone()
                    });
            }
        }
        return changes;
    }

    /// <summary>Validate a private approved baseline before making any requests. Never changes that file.</summary>
    public async Task<JsonObject> CompareBaselineAsync(string url, JsonObject approved, BaselineOptions options,
        CancellationToken cancellationToken = default)
    {
        static JsonObject Result(string state, string reason, JsonArray? changes = null) => new()
        {
            ["kind"] = "agentgate-baseline-comparison",
            ["schemaVersion"] = 1,
            ["status"] = state,
            ["reason"] = reason,
            ["changes"] = changes ?? [],
            ["toolCalls"] = 0
        };
        try
        {
            var previous = approved.DeepClone().AsObject();
            var current = await Collect(url, options, previous, cancellationToken);
            if (!JsonNode.DeepEquals(current["serverName"], previous["serverName"]))
                return Result("blocked", "server identity changed", [new JsonObject { ["field"] = "serverName" }]);
            if (!JsonNode.DeepEquals(current["protocolVersion"], previous["protocolVersion"]))
                return Result("review", "negotiated protocol changed. Review before comparing contracts.", [new JsonObject { ["field"] = "protocolVersion" }]);
            var changes = Differences(previous, current);
            return changes.Count == 0 ? Result("pass", "MCP contract matches") : Result("review", "MCP contract changed", changes);
        }
        catch (BaselineException e) { return Result(e.Status, e.Message); }
        catch (Exception e) when (e is not OutOfMemoryException) { return Result("inconclusive", "could not collect a valid MCP contract"); }
    }
}

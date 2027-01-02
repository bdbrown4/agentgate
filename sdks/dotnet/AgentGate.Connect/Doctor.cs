using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Optional website checks. Domain-root and registry reads are anonymous.</summary>
public sealed record SiteOptions(bool FrontDoor = false, bool DomainRoot = false, bool Storefront = false,
    string[]? Disable = null, string? Registry = null, string? Origin = null, bool AllowCrossOrigin = false,
    int MaxRedirects = 3, int MaxResponseBytes = 524288, int MaxDurationMs = 30000);

/// <summary>Local-only options. Tool execution requires both a case file and its exact tool allowlist.</summary>
public sealed record StdioOptions(bool Legacy = false, string[]? Env = null, string? Cases = null,
    string[]? AllowTools = null);

/// <summary>A finding with a stable identifier and one of pass, warn, fail or skip.</summary>
public sealed record DoctorFinding(string Id, string Status, string Title, string Observed)
{
    /// <summary>Source of a discoverable surface, with sensitive URLs omitted.</summary>
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? DiscoverySource => Id.StartsWith("discovery.", StringComparison.Ordinal)
        && Observed is "body-link" or "head-metadata" or "http-header" or "conventional-fallback" or "ai-catalog"
        ? Observed : null;
    /// <summary>The behavior tested by this check.</summary>
    public string Expected { get; init; } = "";
    /// <summary>Practical guidance for a warning or failure.</summary>
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? Remediation { get; init; }
}

/// <summary>A redacted inspection. Does not retain raw packets, arguments, credentials or server output.</summary>
public sealed partial class DoctorReport
{
    private readonly List<DoctorFinding> checks = [];
    private readonly long start = Stopwatch.GetTimestamp();
    internal DoctorReport(string transport) => Transport = transport;

    /// <summary>Either http or stdio.</summary>
    public string Transport { get; }
    /// <summary>Normalized, operator-selected HTTP target. Absent in local stdio mode.</summary>
    public string? Url { get; internal init; }
    /// <summary>Original scheme, host and non-default port for the HTTP run.</summary>
    public string? Origin { get; internal init; }
    /// <summary>Ordered observations.</summary>
    public IReadOnlyList<DoctorFinding> Checks => checks.AsReadOnly();
    /// <summary>Tool names in pagination order.</summary>
    public IReadOnlyList<string> Listed { get; internal set; } = [];
    /// <summary>Attempts to execute an explicitly allowed local tool.</summary>
    public int ToolCalls { get; internal set; }
    /// <summary>True for interrupted or unavailable transports.</summary>
    public bool Incomplete { get; internal set; }
    /// <summary>Elapsed time in milliseconds.</summary>
    public long DurationMs { get; private set; }
    /// <summary>Protocol, method and whether a session was issued.</summary>
    public JsonObject? Handshake { get; internal set; }
    /// <summary>Machine, text and connection observations for a site.</summary>
    public JsonObject? Assessments { get; internal set; }
    /// <summary>Warnings are advisory. Incomplete runs fail.</summary>
    public bool Ok => !Incomplete && checks.All(c => c.Status != "fail");
    /// <summary>Zero on success, one on failed checks, two on incomplete checks.</summary>
    public int ExitCode => Incomplete ? 2 : Ok ? 0 : 1;

    internal void Add(string id, string status, string? observed = null)
    {
        var key = id;
        while (Guidance.Lookup(key) == null && key.Contains('.')) key = key[..key.LastIndexOf('.')];
        var guide = Guidance.Lookup(key) ?? Guidance.Lookup("fallback")!.Value;
        checks.Add(new(id, status, guide.Title, observed ?? status)
        {
            Expected = guide.Expected,
            Remediation = status is "warn" or "fail" ? guide.Remediation : null
        });
    }

    internal void End() => DurationMs = (long)Stopwatch.GetElapsedTime(start).TotalMilliseconds;

    /// <summary>Serialize the shared native Doctor report for CI.</summary>
    public string ToJson() => JsonSerializer.Serialize(new
    {
        schemaVersion = 1,
        tool = "agentgate-doctor",
        engine = "dotnet",
        agentgate = Doctor.Version,
        Transport,
        Url,
        Origin,
        Ok,
        Incomplete,
        DurationMs,
        Checks,
        summary = new[] { "pass", "warn", "fail", "skip" }.ToDictionary(s => s, s => checks.Count(c => c.Status == s)),
        tools = new { count = Listed.Count, Listed },
        ToolCalls,
        Handshake,
        Assessments
    }, ReportOptions);

    private static readonly JsonSerializerOptions ReportOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull
    };
}

/// <summary>Independent .NET Doctor for operator-selected sites and trusted local executables.</summary>
public sealed partial class Doctor
{
    internal const string Version = AgentGateway.SdkVersion;
    private const string Modern = "2026-07-28";
    private static readonly string[] Revisions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
    private static readonly Regex ToolName = new(@"\A[A-Za-z0-9_.-][A-Za-z0-9_.:/-]{0,127}\z", RegexOptions.NonBacktracking);
    private static readonly JsonDocumentOptions Strict = new() { MaxDepth = 48, AllowDuplicateProperties = false };
    private readonly int timeout;
    private readonly string[] expected;

    /// <summary>Configure the per-request deadline and names that must be listed.</summary>
    public Doctor(int timeoutMs = 5000, IEnumerable<string>? expectTools = null)
    {
        timeout = timeoutMs;
        expected = expectTools?.ToArray() ?? [];
        if (timeout is < 1 or > 120000 || expected.Any(n => !ToolName.IsMatch(n)))
            throw new ArgumentException("Invalid timeout or expected tool names.");
    }

    private static string Status(bool ok, string failure = "fail") => ok ? "pass" : failure;
    private static string? Text(JsonNode? v) => v is JsonValue value && value.TryGetValue<string>(out var s) ? s : null;
    private static bool Nonblank(JsonNode? v) => !string.IsNullOrWhiteSpace(Text(v));
    private static bool? Flag(JsonNode? v) => v is JsonValue value && value.TryGetValue<bool>(out var f) ? f : null;
    private static double? Number(JsonNode? v) =>
        v is JsonValue x && x.TryGetValue<double>(out var n) && double.IsFinite(n) ? n : null;
    private static JsonNode? Parse(ReadOnlySpan<byte> bytes) => JsonNode.Parse(bytes, documentOptions: Strict);
    private static bool Contains(JsonNode? v, string value) =>
        v is JsonArray a && a.Any(item => Text(item) == value);
    private static bool Optional(JsonObject o, string key, string value) => !o.ContainsKey(key) || Text(o[key]) == value;
    private static void Require(bool valid)
    {
        if (!valid) throw new InvalidDataException("Invalid protocol data.");
    }

    private CancellationTokenSource Deadline(CancellationToken cancellation)
    {
        var source = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        source.CancelAfter(Math.Max(30000, timeout * 2));
        return source;
    }

    /// <summary>Inspect one trusted URL. Off-origin public HTTPS probes are opt-in and anonymous. Redirects are bounded.</summary>
    public async Task<DoctorReport> CheckAsync(string url, SiteOptions? options = null,
        IReadOnlyDictionary<string, string>? headers = null, CancellationToken cancellationToken = default)
    {
        var target = Resolve(null, url);
        options ??= new();
        var disabled = options.Disable ?? [];
        if (target == null || options.MaxRedirects is < 0 or > 10 || options.MaxResponseBytes is < 1 or > 16777216 ||
            options.MaxDurationMs is < 1 or > 600000 || disabled.Any(d => d is not ("mcp" or "a2a" or "aiCatalog" or "guides" or "ucp" or "llmsTxt")) ||
            (disabled.Contains("mcp") && (expected.Length != 0 || options.Registry != null)) ||
            (options.Registry != null && !RegistryManifest.IsName(options.Registry)))
            throw new ArgumentException("Invalid website options or URL.");
        if (options.Origin != null)
        {
            var origin = Resolve(null, options.Origin);
            if (origin?.AbsolutePath != "/") throw new ArgumentException("Origin must not include a path.");
            options = options with { Origin = origin.GetLeftPart(UriPartial.Authority) };
        }
        if (headers?.Count > 0 && target.Scheme != "https" && target.Host is not ("127.0.0.1" or "[::1]"))
            throw new ArgumentException("Credentials require HTTPS or a literal loopback address.");
        var auth = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (headers != null)
            foreach (var (k, v) in headers)
                if (k.ToLowerInvariant() is not ("authorization" or "x-api-key") || string.IsNullOrWhiteSpace(v)
                    || v.Any(char.IsControl) || !auth.TryAdd(k, v))
                    throw new ArgumentException("Use Authorization or X-API-Key.");
        var report = new DoctorReport("http") { Url = target.AbsoluteUri, Origin = target.GetLeftPart(UriPartial.Authority) };
        using var deadline = Deadline(cancellationToken);
        deadline.CancelAfter(options.MaxDurationMs);
        using var site = new Site(target, timeout, auth) { Limits = options };
        try { await InspectSite(report, site, options, deadline.Token); }
        catch (MarkupTooComplex)
        {
            report.Incomplete = true;
            report.Add("doctor.transport", "fail", "HTML exceeded the safe parsing budget");
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            report.Incomplete = ex is OperationCanceledException or IOException or HttpRequestException;
            report.Add("doctor.transport", "fail", "Unable to complete same-origin inspection");
        }
        if (options.DomainRoot && !report.Checks.Any(c => c.Id == "domain-root.mcp"))
        {
            report.Add("domain-root.mcp", "skip");
            report.Add("domain-root.alias", "skip");
        }
        if (options.Registry != null && !report.Checks.Any(c => c.Id == "registry.mcp")) report.Add("registry.mcp", "skip");
        report.Add("doctor.never-calls-tools", "pass", "No business tools called");
        if (site.OriginViolation) report.Add("network.origin-bound", "fail", "Redirect left the allowed origin");
        if (report.Assessments == null) Assess(report, report.Incomplete ? "incomplete" : "no-endpoint");
        report.End();
        return report;
    }

    /// <summary>Start a trusted executable with literal arguments. Only validated local cases may call tools.</summary>
    public async Task<DoctorReport> CheckStdioAsync(IReadOnlyList<string> command, StdioOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        options ??= new();
        var plan = LoadPlan(options.Cases, options.AllowTools ?? []);
        var start = Local.StartOptions(command, options.Env ?? []);
        var report = new DoctorReport("stdio");
        using var deadline = Deadline(cancellationToken);
        try
        {
            deadline.Token.ThrowIfCancellationRequested();
            await using var local = new Local(start, timeout);
            await InspectMcp(report, local, options.Legacy, plan, deadline.Token);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            report.Incomplete = true;
            report.Add("doctor.transport", "fail", "Unable to complete local inspection");
        }
        report.End();
        return report;
    }
}

using Microsoft.AspNetCore.Http;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace AgentGate.Connect;

/// <summary>Fixed-label MCP totals. Hour is the UTC hour start in Unix milliseconds.</summary>
public sealed record McpCount(
    [property: JsonPropertyName("hour")] long Hour,
    [property: JsonPropertyName("method")] string Method,
    [property: JsonPropertyName("protocol")] string Protocol,
    [property: JsonPropertyName("source")] string Source,
    [property: JsonPropertyName("outcome")] string Outcome,
    [property: JsonPropertyName("count")] long Count);

/// <summary>Per-instance operation totals. Assign to GatewayOptions.McpAnalytics to enable.</summary>
public sealed class McpAnalytics
{
    private const long HourMs = 3_600_000;
    private readonly object sync = new();
    private readonly int hours;
    private readonly Func<HttpRequest, string?>? classify;
    private readonly Action<McpCount>? onCount;
    private readonly Dictionary<(long, string, string, string, string), McpCount> totals = [];
    private long current;

    /// <summary>Classification is a hint only. Only monitor, test and referral override unattributed.</summary>
    public McpAnalytics(int hours = 24, Func<HttpRequest, string?>? classify = null, Action<McpCount>? onCount = null)
    {
        if (hours is < 1 or > 24) throw new ArgumentOutOfRangeException(nameof(hours));
        this.hours = hours;
        this.classify = classify;
        this.onCount = onCount;
    }

    private long Prune()
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / HourMs * HourMs;
        if (now != current)
        {
            foreach (var key in totals.Keys.Where(k => k.Item1 > now || k.Item1 <= now - hours * HourMs).ToArray())
                totals.Remove(key);
            current = now;
        }
        return now;
    }

    /// <summary>Detached, unordered totals including the current UTC hour.</summary>
    public IReadOnlyList<McpCount> Snapshot()
    {
        lock (sync)
        {
            Prune();
            return totals.Values.ToArray();
        }
    }

    internal static string Outcome(JsonObject? rpc, bool pending)
    {
        if (rpc is null) return "cancelled";
        if (rpc["error"] != null || rpc["result"] is not JsonObject result) return "error";
        if (pending || AgentGateway.Str(result["resultType"]) == "input_required") return "pending";
        return AgentGateway.Bool(result["isError"]) || result["error"] != null ? "error" : "success";
    }

    internal void Observe(HttpRequest request, string? method, bool modern, string outcome)
    {
        if (method is not ("initialize" or "server/discover" or "tools/list" or "tools/call")) return;
        var source = "unattributed";
        try
        {
            var hint = classify?.Invoke(request);
            if (hint is "test" or "monitor" or "referral") source = hint;
        }
        catch (Exception) { /* Unknown source. */ }
        var protocol = modern ? "modern" : "legacy";
        McpCount delta;
        lock (sync)
        {
            var hour = Prune();
            var key = (hour, method, protocol, source, outcome);
            delta = new(hour, method, protocol, source, outcome, 1);
            totals[key] = totals.TryGetValue(key, out var old) ? old with { Count = old.Count + 1 } : delta;
        }
        try { onCount?.Invoke(delta); }
        catch (Exception) { /* Sink failures must not change the response. */ }
    }
}

using System.Text.Json.Serialization;

namespace AgentGate.Connect;

/// <summary>Effect of a matching policy rule, serialized as a lowercase name.</summary>
[JsonConverter(typeof(PolicyEffectConverter))]
public enum PolicyEffect
{
    /// <summary>Refuse the operation, including an uninitialized policy effect.</summary>
    [JsonStringEnumMemberName("deny")] Deny,
    /// <summary>Allow this operation subject to gateway access controls.</summary>
    [JsonStringEnumMemberName("allow")] Allow,
    /// <summary>Request approval.</summary>
    [JsonStringEnumMemberName("ask")] Ask
}

// Reject numeric effects even when a host uses the default JSON options.
// An ordinal must never designate a permission.
internal sealed class PolicyEffectConverter() : JsonStringEnumConverter<PolicyEffect>(allowIntegerValues: false);

/// <summary>One policy rule. ExpiresAt is Unix time in milliseconds. Unset limits are unbounded.</summary>
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record PolicyRule(
    [property: JsonRequired, JsonPropertyName("effect")] PolicyEffect Effect,
    [property: JsonPropertyName("tool")] string? Tool = null,
    [property: JsonPropertyName("read")] bool Read = false,
    [property: JsonPropertyName("scopes")] IReadOnlyList<string>? Scopes = null,
    [property: JsonPropertyName("expiresAt")] long? ExpiresAt = null,
    [property: JsonPropertyName("maxUses")] int? MaxUses = null,
    [property: JsonPropertyName("perPrincipal")] int? PerPrincipal = null)
{
    /// <summary>Require a positive read-only classification from the application.</summary>
    public static PolicyRule ReadOnly(string? tool = null) => new(PolicyEffect.Allow, tool, Read: true);
    /// <summary>Ask a human every time.</summary>
    public static PolicyRule AskEveryTime(string? tool = null) => new(PolicyEffect.Ask, tool);
    /// <summary>Single-use authorization.</summary>
    public static PolicyRule AllowOnce(string? tool = null) => Bounded(1, tool);
    /// <summary>Time-limited permission.</summary>
    public static PolicyRule TimeLimited(TimeSpan duration, string? tool = null) =>
        new(PolicyEffect.Allow, tool, ExpiresAt: (DateTimeOffset.UtcNow + duration).ToUnixTimeMilliseconds());
    /// <summary>Limit uses across all callers.</summary>
    public static PolicyRule Bounded(int uses, string? tool = null) => new(PolicyEffect.Allow, tool, MaxUses: uses);
    /// <summary>Block matched callers, taking priority over allows.</summary>
    public static PolicyRule Denied(string? tool = null) => new(PolicyEffect.Deny, tool);
}

/// <summary>One decision, including whether a rule use was atomically consumed.</summary>
public sealed record PolicyDecision(PolicyEffect Effect, string Reason, PolicyRule? Rule = null, bool Consumed = false);

/// <summary>Thread-safe, in-process rule evaluation. Decide is read-only. Authorize reserves a use.</summary>
public sealed class ToolPolicy
{
    private sealed class Entry(PolicyRule rule)
    {
        public readonly PolicyRule Rule = rule;
        public int Uses;
        public readonly Dictionary<string, int> Counts = new(StringComparer.Ordinal);
        public void Tick(string id)
        {
            Uses++;
            if (Rule.PerPrincipal != null) Counts[id] = Counts.GetValueOrDefault(id) + 1;
        }
    }

    private readonly List<Entry> states = [];
    private readonly Lock sync = new();
    private readonly Func<string, bool>? readOnly;
    private readonly TimeProvider clock;
    private readonly PolicyEffect fallback;
    private bool paused;

    /// <summary>The predicate is evaluated under the policy lock. Keep it synchronous and free of side effects.</summary>
    public ToolPolicy(IEnumerable<PolicyRule>? rules = null, PolicyEffect defaultEffect = PolicyEffect.Ask,
        Func<string, bool>? isReadOnly = null, TimeProvider? clock = null)
    {
        this.clock = clock ?? TimeProvider.System;
        fallback = Enum.IsDefined(defaultEffect) ? defaultEffect : throw new ArgumentOutOfRangeException(nameof(defaultEffect));
        readOnly = isReadOnly;
        foreach (var rule in rules ?? []) AddRule(rule);
    }

    /// <summary>True when all authorizations are blocked.</summary>
    public bool Paused { get { lock (sync) return paused; } }
    /// <summary>Deny all tools temporarily.</summary>
    public void Pause() { lock (sync) paused = true; }
    /// <summary>Resume without resetting use limits.</summary>
    public void Resume() { lock (sync) paused = false; }
    /// <summary>Append a rule. Existing decisions retain their original rule identity.</summary>
    public void AddRule(PolicyRule rule)
    {
        if (!Enum.IsDefined(rule.Effect)) throw new ArgumentException("Invalid policy effect", nameof(rule));
        var snapshot = rule with { Scopes = rule.Scopes == null ? null : Array.AsReadOnly(rule.Scopes.ToArray()) };
        lock (sync) states.Add(new(snapshot));
    }
    /// <summary>Remove a tool, wildcard rules only with *, or all rules with no argument.</summary>
    public int Revoke(string? tool = null)
    {
        lock (sync) return states.RemoveAll(x => string.IsNullOrEmpty(tool) || (x.Rule.Tool is null or "" ? "*" : x.Rule.Tool) == tool);
    }
    /// <summary>Return the active rule declarations in insertion order.</summary>
    public PolicyRule[] Rules() { lock (sync) return states.Select(s => s.Rule).ToArray(); }

    private bool Matches(Entry state, string tool, Principal who)
    {
        var r = state.Rule;
        return (r.Tool is null or "" or "*" || r.Tool == tool)
            && (!r.Read || readOnly?.Invoke(tool) == true)
            && (r.Scopes?.All(who.Scopes.Contains) ?? true)
            && (!r.ExpiresAt.HasValue || clock.GetUtcNow().ToUnixTimeMilliseconds() < r.ExpiresAt)
            && (!r.MaxUses.HasValue || state.Uses < r.MaxUses)
            && (!r.PerPrincipal.HasValue || state.Counts.GetValueOrDefault(who.Id) < r.PerPrincipal);
    }

    private (PolicyDecision Decision, Entry? Entry) Choose(string tool, Principal who)
    {
        if (paused) return (new(PolicyEffect.Deny, "paused"), null);
        var entry = states.Where(s => Matches(s, tool, who))
            .OrderByDescending(s => s.Rule.Effect == PolicyEffect.Deny)
            .ThenByDescending(s => s.Rule.Tool is not (null or "" or "*")).FirstOrDefault();
        if (entry == null) return (new(fallback, "default"), null);
        var reason = entry.Rule.Effect switch
        {
            PolicyEffect.Deny => "denied",
            PolicyEffect.Allow => "allowed",
            _ => "ask"
        };
        return (new(entry.Rule.Effect, reason, entry.Rule), entry);
    }

    /// <summary>Inspect a decision without reserving a use.</summary>
    public PolicyDecision Decide(string tool, Principal who) { lock (sync) return Choose(tool, who).Decision; }
    /// <summary>Evaluate and consume an explicit allow in a single critical section.</summary>
    public PolicyDecision Authorize(string tool, Principal who)
    {
        lock (sync)
        {
            var (decision, entry) = Choose(tool, who);
            if (entry == null || decision.Effect != PolicyEffect.Allow) return decision;
            if (!Matches(entry, tool, who)) return new(PolicyEffect.Deny, "denied", entry.Rule);
            entry.Tick(who.Id);
            return decision with { Consumed = true };
        }
    }
    /// <summary>Consume a rule from Decide or look up the current one. A revoked rule cannot be reused.</summary>
    public bool Consume(string tool, Principal who, PolicyRule? rule = null)
    {
        lock (sync)
        {
            if (paused) return false;
            rule ??= Choose(tool, who).Decision.Rule;
            if (rule == null) return true;
            var entry = states.Find(s => ReferenceEquals(s.Rule, rule));
            if (entry == null || !Matches(entry, tool, who)) return false;
            entry.Tick(who.Id);
            return true;
        }
    }
}

using Microsoft.AspNetCore.WebUtilities;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect.Payments;

/// <summary>Stable MPP error. The exception contains no payment credentials.</summary>
public sealed class MppException(string code, JsonObject? receipt = null) : ArgumentException(code)
{
    /// <summary>Interoperable reason code.</summary>
    public string Code { get; } = code;
    /// <summary>Acceptance evidence on a pending or parked delivery.</summary>
    public JsonObject? Receipt { get; } = receipt;
}

/// <summary>Implement using a local adapter for the processor verifying the payment.</summary>
public interface IMppMethod
{
    /// <summary>Name, supported versions and a simulated flag.</summary>
    JsonObject Capabilities();
    /// <summary>Set true only if verification deduplicates by challenge ID, including retries after an unknown result.</summary>
    bool Idempotent => AgentGateway.Bool(Capabilities()["idempotent"]);
    /// <summary>Return an acceptance reference. Throw MppException("verification_failed") for a definitive refusal only.
    /// A timeout or any other exception leaves the payment unconfirmed and blocks a fresh charge.</summary>
    ValueTask<string> VerifyAsync(JsonObject challenge, JsonObject payload, CancellationToken token);
}

/// <summary>Simulated proofs only. This adapter never settles a payment.</summary>
public sealed class SandboxMppMethod : IMppMethod
{
    private readonly string secret;
    /// <summary>Use a shared test secret across local workers or an unpredictable per-instance secret by default.</summary>
    public SandboxMppMethod(string? secret = null)
    {
        this.secret = string.IsNullOrEmpty(secret) ? Mpp.Encode(RandomNumberGenerator.GetBytes(32)) : secret;
    }
    /// <inheritdoc/>
    public JsonObject Capabilities() => new() { ["name"] = "sandbox", ["versions"] = new JsonArray("1"), ["simulated"] = true };
    /// <inheritdoc/>
    public bool Idempotent => true;
    /// <summary>Create simulated evidence for the specific ID.</summary>
    public JsonObject Issue(string id) => new() { ["proof"] = Mpp.Encode(Mpp.Mac(id, secret)) };
    /// <inheritdoc/>
    public ValueTask<string> VerifyAsync(JsonObject challenge, JsonObject payload, CancellationToken token)
    {
        if (!SandboxAccess.Allowed) throw new MppException("verification_failed");
        var id = Mpp.S(challenge["id"]);
        if (id.Length < 16 || !Mpp.Same(Mpp.S(payload["proof"]), Mpp.S(Issue(id)["proof"]))) throw new MppException("verification_failed");
        return ValueTask.FromResult("mpp_sbx_" + id[..16]);
    }
}

/// <summary>One-time payment method selection, verification and durable fulfillment.</summary>
public sealed partial class Mpp
{
    /// <summary>HTTP snapshot.</summary>
    public const string Draft = "draft-httpauth-payment-01";
    /// <summary>MCP binding snapshot.</summary>
    public const string McpBinding = "draft-payment-transport-mcp-00";
    internal const string Header = "Payment-Authorization";
    private static readonly string[] Fields = ["realm", "id", "method", "intent", "request", "expires", "digest", "description", "opaque", "header"];
    private static readonly Regex Scheme = new(@"^Payment\s+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    private static readonly Regex Parameter = new(@"\G([A-Za-z0-9_-]+)\s*=\s*""((?:[^""\\]|\\.)*)""\s*", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(250));
    private readonly IStateStore store;
    private readonly string key, realm, defaultMethod, intent;
    private readonly Dictionary<string, IMppMethod> methods = new(StringComparer.Ordinal);
    private readonly TimeSpan lifetime;
    private TimeSpan Retention => lifetime + TimeSpan.FromSeconds(60);
    /// <summary>Duration of a fulfillment claim between renewals.</summary>
    public TimeSpan Lease { get; }
    /// <summary>For application timestamps. Storage retries use a monotonic clock.</summary>
    public TimeProvider Clock { get; init; } = TimeProvider.System;
    private long Now => Clock.GetUtcNow().ToUnixTimeMilliseconds();

    /// <summary>Use a shared atomic store and the same host-owned challenge key on all workers.</summary>
    public Mpp(IStateStore store, string realm, string challengeKey, IEnumerable<IMppMethod> methods, string defaultMethod,
               string intent = "charge", TimeSpan? ttl = null, TimeSpan? lease = null)
    {
        this.store = store;
        this.realm = realm;
        key = challengeKey;
        this.intent = intent;
        this.defaultMethod = defaultMethod;
        lifetime = ttl ?? TimeSpan.FromMinutes(5);
        Lease = lease ?? TimeSpan.FromSeconds(30);
        if (realm.Length == 0 || Invalid(realm) || realm.Contains('|') || realm.Any(c => c > 126) ||
            string.IsNullOrEmpty(intent) || Invalid(intent) || intent.Contains('|') || intent.Any(c => c > 126))
            throw new ArgumentException("MPP realm and intent must be printable ASCII without '|'.");
        if (key.Length == 0 || lifetime <= TimeSpan.Zero || Lease <= TimeSpan.Zero)
            throw new ArgumentException("Expected a key, positive lifetime and lease");
        foreach (var method in methods)
        {
            var name = S(method.Capabilities()["name"]);
            if (name.Length == 0 || Invalid(name) || name.Contains('|') || name.Any(c => c > 126) ||
                !this.methods.TryAdd(name, method))
                throw new ArgumentException("Expected unique printable method names without '|'.");
        }
        _ = Method(defaultMethod);
    }
    internal bool Simulated => methods.Values.Any(m => AgentGateway.Bool(m.Capabilities()["simulated"]));
    /// <summary>Select a configured processor, or refuse the unknown name.</summary>
    public IMppMethod Method(string name) => methods.TryGetValue(name, out var method) ? method : throw new MppException("unsupported_method");
    internal static string S(JsonNode? v) => v is JsonValue j && j.TryGetValue<string>(out var s) ? s : "";
    private static bool Invalid(string s) => s.Any(c => c < 32 || c == 127);
    private static void Check(bool ok, string code = "malformed") { if (!ok) throw new MppException(code); }
    private static string Stamp(DateTimeOffset d) => d.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    internal static string Encode(byte[] bytes) => WebEncoders.Base64UrlEncode(bytes);
    internal static byte[] Mac(string s, string key) => HMACSHA256.HashData(Encoding.UTF8.GetBytes(key), Encoding.UTF8.GetBytes(s));
    internal static string Digest(string s) => Encode(SHA256.HashData(Encoding.UTF8.GetBytes(s)));
    internal static bool Same(string a, string b) => CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(a), Encoding.UTF8.GetBytes(b));
    private static string EncodeObject(JsonObject v) => Encode(Encoding.UTF8.GetBytes(Arguments.StableStringify(v)));

    /// <summary>Quote a challenge for a WWW-Authenticate response header.</summary>
    public static string SerializeChallenge(JsonObject c)
    {
        Check(Fields.Take(5).All(k => S(c[k]).Length > 0) && (!c.ContainsKey("header") || S(c["header"]) == Header));
        Check(c.All(e => e.Value is JsonValue v && v.TryGetValue<string>(out var s) && !Invalid(s)));
        return "Payment " + string.Join(", ", Fields.Where(k => S(c[k]).Length > 0)
            .Select(k => k + "=\"" + S(c[k]).Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""));
    }

    /// <summary>Parse quoted parameters without accepting duplicates or unparsed text.</summary>
    public static JsonObject ParseChallenge(string raw)
    {
        Check(raw.Length <= 65536 && !Invalid(raw.Replace("\t", "")));
        var s = raw.Trim();
        var start = Scheme.Match(s); Check(start.Success);
        int i = start.Length;
        var fields = new JsonObject();
        while (true)
        {
            var match = Parameter.Match(s, i); Check(match.Success);
            var k = match.Groups[1].Value.ToLowerInvariant();
            Check(!fields.ContainsKey(k));
            fields[k] = Regex.Replace(match.Groups[2].Value, @"\\(.)", "$1");
            i += match.Length;
            if (i == s.Length) break;
            Check(s[i++] == ',');
            while (i < s.Length && char.IsWhiteSpace(s[i])) i++;
        }
        _ = SerializeChallenge(fields);
        var result = new JsonObject();
        foreach (var k in Fields) if (S(fields[k]).Length != 0) result[k] = S(fields[k]);
        return result;
    }
    /// <summary>Encode a payment credential for a sensitive request header.</summary>
    public static string EncodeCredential(JsonObject credential) => EncodeObject(credential);
    /// <summary>Encode the method receipt.</summary>
    public static string EncodeReceipt(JsonObject receipt) => EncodeObject(receipt);
    /// <summary>Decode a bounded, strict JSON credential. Verification is a separate step.</summary>
    public static JsonObject DecodeCredential(string raw)
    {
        try
        {
            Check(raw.Length <= 1048576);
            var text = Scheme.Replace(raw, "", 1).Trim();
            byte[] buf = WebEncoders.Base64UrlDecode(text);
            Check(Encode(buf) == text);
            var item = JsonNode.Parse(buf, null, new() { AllowDuplicateProperties = false, MaxDepth = 48 })!.AsObject();
            if (item["challenge"] is JsonObject challenge) item["challenge"] = SerializeChallenge(challenge);
            Check(item["challenge"] is JsonValue j && j.TryGetValue<string>(out _) && item["payload"] is JsonObject);
            return item;
        }
        catch (Exception e) when (e is not OperationCanceledException) { throw new MppException("malformed"); }
    }

    private string Id(JsonObject c)
    {
        var parts = new List<string> { "mpp1" };
        foreach (string k in new[] { "realm", "method", "intent", "request", "expires", "digest", "opaque", "header" })
        {
            if (k == "header" && c[k] is null) continue;
            string value = S(c[k]); Check(!Invalid(value) && !value.Contains('|')); parts.Add(value);
        }
        return Convert.ToHexStringLower(Mac(string.Join('|', parts), key).AsSpan(0, 16));
    }
    /// <summary>Issue a short-lived, request-specific challenge. A fresh nonce is the default opaque value.</summary>
    public JsonObject Issue(JsonObject request, string? method = null, string? description = null, string? opaque = null, string? header = null)
    {
        method ??= defaultMethod;
        _ = Method(method);
        string raw = Arguments.StableStringify(request);
        var c = new JsonObject
        {
            ["realm"] = realm,
            ["method"] = method,
            ["intent"] = intent,
            ["expires"] = Stamp(Clock.GetUtcNow() + lifetime),
            ["digest"] = "sha-256=" + Digest(raw),
            ["request"] = Encode(Encoding.UTF8.GetBytes(raw))
        };
        opaque ??= EncodeObject(new JsonObject { ["nonce"] = Guid.NewGuid().ToString() });
        if (opaque.Length > 0) c["opaque"] = opaque;
        if (header != null) c["header"] = header;
        if (description != null) c["description"] = description;
        c["id"] = Id(c);
        _ = SerializeChallenge(c);
        return c;
    }
    internal JsonObject Bind(JsonObject request, JsonObject price, Principal principal)
    {
        JsonObject result = request.DeepClone().AsObject();
        result.Remove("agAccount"); result["amount"] = price.DeepClone();
        if (!principal.Anonymous) result["agAccount"] = Encode(Mac(Arguments.StableStringify(new JsonArray("subject", principal.Tenant ?? "", principal.Id)), key));
        return result;
    }

    /// <summary>Verify exact terms, the challenge lifetime, optional method and transport. Only one worker verifies payment.</summary>
    public async ValueTask<JsonObject> VerifyAsync(string credential, JsonObject request, string? method = null,
          string? transport = null, CancellationToken token = default)
    {
        var proof = DecodeCredential(credential);
        JsonObject c;
        try { c = ParseChallenge(S(proof["challenge"])); }
        catch (ArgumentException) { throw new MppException("invalid_challenge"); }
        Check(transport is null || transport == ((string?)c["header"] ?? "Authorization"), "invalid_challenge");
        var id = S(c["id"]);
        Check(method is null || S(c["method"]) == method, "method_mismatch");
        Check(Same(id, Id(c)) && S(c["realm"]) == realm && S(c["intent"]) == intent, "invalid_challenge");
        Check(S(c["request"]) == EncodeObject(request), "request_mismatch");
        Check(DateTimeOffset.TryParse(S(c["expires"]), CultureInfo.InvariantCulture,
            DateTimeStyles.RoundtripKind, out var exp), "invalid_challenge");
        var verifier = Method(S(c["method"]));
        var payload = proof["payload"]!.AsObject();
        var hash = Digest(Arguments.StableStringify(payload));
        token.ThrowIfCancellationRequested();
        JsonObject? receipt = null;
        try
        {
            var retry = await EnterAsync(c, hash, exp, verifier.Idempotent);
            if (retry == null) return await RecoverAsync(c, hash, CancellationToken.None);
            if (token.IsCancellationRequested)
            {
                if (retry.Value)
                {
                    await store.CompareAndSetAsync("mpp:retry:" + id, "consumed", hash, Retention);
                }
                else await ReleaseProofAsync(id, hash);
                token.ThrowIfCancellationRequested();
            }

            // From this point the processor may accept the proof. A caller disconnect
            // or an SDK request timeout cannot cancel the durable outcome write.
            string reference;
            try
            {
                reference = await verifier.VerifyAsync(c.DeepClone().AsObject(), payload, CancellationToken.None);
                if (string.IsNullOrEmpty(reference)) throw new InvalidOperationException("Missing payment reference");
            }
            catch (MppException error) when (error.Code == "verification_failed" && !retry.Value)
            {
                // A definitive first refusal leaves the challenge available for a corrected proof.
                await ReleaseProofAsync(id, hash);
                throw new MppException("verification_failed");
            }
            catch (Exception)
            {
                if (verifier.Idempotent)
                    await RetryStoreAsync(() => store.SetAsync("mpp:retry:" + id, hash, Retention));
                throw new MppException("in_progress");
            }
            receipt = new()
            {
                ["status"] = "success",
                ["method"] = S(c["method"]),
                ["timestamp"] = Stamp(Clock.GetUtcNow()),
                ["reference"] = reference
            };
            await RetryStoreAsync(() => store.SetAsync("mpp:accepted:" + id, receipt, Retention));
            return await BeginAsync(c, receipt, CancellationToken.None)
                ?? await RecoverAsync(c, hash, CancellationToken.None);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        catch (MppException) { throw; }
        catch (Exception) { throw new MppException("in_progress", receipt); }
    }

    // Null means recover a durable result. False marks the original dispatch.
    // True is exclusively for an opted-in verifier retry of exactly this proof.
    private async ValueTask<bool?> EnterAsync(JsonObject challenge, string hash, DateTimeOffset expires, bool idempotent)
    {
        var id = S(challenge["id"]);
        var key = "mpp:used:" + id;
        var payloadKey = "mpp:payload:" + id;
        var seen = await store.GetAsync(key);
        if (seen is JsonValue value)
        {
            Check(Same(S(value), hash), "verification_failed");
            if (!idempotent || expires.ToUnixTimeMilliseconds() < Now ||
                !Same(S(await store.GetAsync("mpp:retry:" + id)), hash)) return null;
            if (await OutcomeAsync(id) != null || await store.GetAsync("mpp:accepted:" + id) != null) return null;
            Check(Same(S(await store.GetAsync(payloadKey)), hash), "verification_failed");
            return await store.CompareAndSetAsync("mpp:retry:" + id, hash, "consumed", Retention) ? true : null;
        }
        if (seen != null && (seen is not JsonObject || S(seen["status"]) != "released"))
            throw new MppException("in_progress");

        var marker = new JsonObject { ["owner"] = Guid.NewGuid().ToString(), ["proof"] = hash, ["status"] = "preparing" };
        var ttl = TimeSpan.FromSeconds(10);
        try
        {
            if (!(seen == null ? await store.AddAsync(key, marker, ttl)
                : await store.CompareAndSetAsync(key, seen, marker, ttl)))
                return null;
            if (await OutcomeAsync(id) != null || await store.GetAsync("mpp:accepted:" + id) != null)
            {
                await ReleaseAsync(id, marker);
                return null;
            }
            Check(expires.ToUnixTimeMilliseconds() >= Now, "expired");
            var old = await store.GetAsync(payloadKey);
            Check(JsonNode.DeepEquals(marker, await store.GetAsync(key)), "in_progress");
            // Never overwrite an existing proof. A retired preflight paused
            // across lease expiry can race a new worker using the same value.
            // A UUID tombstone on a first refusal makes that transition unique.
            var bound = old switch
            {
                null => await store.AddAsync(payloadKey, hash, Retention),
                JsonValue => Same(S(old), hash),
                JsonObject when S(old["status"]) == "released" && S(old["owner"]).Length > 0 =>
                    await store.CompareAndSetAsync(payloadKey, old, hash, Retention),
                _ => false
            };
            Check(bound, "in_progress");
            Check(expires.ToUnixTimeMilliseconds() >= Now, "expired");
            if (!await store.CompareAndSetAsync(key, marker, hash, Retention))
                throw new MppException("in_progress");
            return false;
        }
        catch
        {
            // Expired or replaced owners can never clear another worker's lease.
            await ReleaseAsync(id, marker);
            throw;
        }
    }

    private async ValueTask ReleaseProofAsync(string id, string hash)
    {
        var released = new JsonObject { ["status"] = "released", ["owner"] = Guid.NewGuid().ToString() };
        var key = "mpp:payload:" + id;
        await RetryStoreAsync(async () =>
        {
            if (!await store.CompareAndSetAsync(key, hash, released, Retention) &&
                !JsonNode.DeepEquals(released, await store.GetAsync(key)))
                throw new MppException("in_progress");
        });
        await ReleaseAsync(id, JsonValue.Create(hash)!);
    }

    private async ValueTask ReleaseAsync(string id, JsonNode owner)
    {
        try
        {
            await RetryStoreAsync(async () =>
            {
                _ = await store.CompareAndSetAsync("mpp:used:" + id, owner,
                    new JsonObject { ["status"] = "released", ["owner"] = Guid.NewGuid().ToString() }, TimeSpan.FromSeconds(10));
            });
        }
        catch (Exception) { /* The short preparation lease expires independently. */ }
    }

    private static async ValueTask RetryStoreAsync(Func<ValueTask> action)
    {
        for (int i = 0; ; i++)
        {
            try { await action(); return; }
            catch (Exception) when (i < 2) { await Task.Delay(10 << i); }
        }
    }
}

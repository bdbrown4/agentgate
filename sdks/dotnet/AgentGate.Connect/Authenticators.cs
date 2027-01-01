using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.IdentityModel.Tokens;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Issuer and expected audiences. Configure either inline JWKS or a JWKS URI.
/// Cache, refresh and IO times are milliseconds. Clock tolerance is seconds.</summary>
public sealed record JwtOptions(string Issuer, string[]? Audience = null, JsonObject? Jwks = null,
    string? JwksUri = null, string[]? Algorithms = null, bool AllowAnyAudience = false,
    string? ScopesClaim = null, string? NameClaim = null, int ClockToleranceSeconds = 0,
    int JwksCacheMs = 600000, int JwksRefreshCooldownMs = 30000, int JwksTimeoutMs = 5000,
    int JwksMaxBytes = 1048576, HttpClient? Client = null);

/// <summary>Trusted introspection provider. Injected clients must refuse redirects and ignore ambient credentials.
/// Send the raw client credentials. End-user tokens require sub or a stable username. The exact endpoint
/// string identifies the provider unless Namespace specifies another unique, stable namespace.</summary>
public sealed record IntrospectionOptions(string Endpoint, string ClientId, string ClientSecret,
    string[]? Audience = null, bool AllowAnyAudience = false, string? ScopesClaim = null,
    string? NameClaim = null, int TimeoutMs = 5000, int MaxBytes = 1048576, HttpClient? Client = null,
    string? Namespace = null)
{
    /// <inheritdoc/>
    public override string ToString() => nameof(IntrospectionOptions);
}

internal static class IdentityDocument
{
    private static readonly HttpClient Http = OutboundHttp.Client();

    internal static void Validate(string? endpoint, int timeout, int limit)
    {
        if (timeout < 1 || limit < 1 || !Uri.TryCreate(endpoint, UriKind.Absolute, out var uri)
            || uri.UserInfo.Length != 0 || uri.Fragment.Length != 0 ||
            uri.Scheme != "https" && !(uri.Scheme == "http" && uri.IsLoopback))
            throw new ArgumentException("Supply a trusted HTTPS identity endpoint and positive timeout and size limits.");
    }

    internal static async Task<JsonObject> ReadAsync(HttpRequestMessage request, HttpClient? client,
        int timeout, int limit, CancellationToken token)
    {
        using var timer = CancellationTokenSource.CreateLinkedTokenSource(token);
        timer.CancelAfter(timeout);
        var ct = timer.Token;
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        request.Headers.AcceptEncoding.ParseAdd("identity");
        using var response = await (client ?? Http).SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        response.EnsureSuccessStatusCode();
        if (response.Content.Headers.ContentLength > limit) throw new InvalidDataException();
        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        using var bytes = new MemoryStream();
        var block = new byte[16384];
        int count;
        while ((count = await stream.ReadAsync(block, ct)) > 0)
        {
            if (bytes.Length + count > limit) throw new InvalidDataException();
            bytes.Write(block, 0, count);
        }
        ct.ThrowIfCancellationRequested();
        return JsonNode.Parse(bytes.ToArray())?.AsObject() ?? throw new InvalidDataException();
    }

    internal static string? Text(JsonNode? node) =>
        node is JsonValue v && v.TryGetValue<string>(out var value) ? value : null;

    internal static bool Audience(JsonNode? node, string[] expected) => node is JsonArray array
        ? array.Any(x => Text(x) is { Length: > 0 } text && expected.Contains(text))
        : Text(node) is { Length: > 0 } name && expected.Contains(name);

    internal static Principal Map(JsonObject doc, string id, string? nameClaim, string? scopeClaim)
    {
        var name = new[] { nameClaim, "name", "username", "sub" }.Where(k => !string.IsNullOrEmpty(k))
            .Select(k => Text(doc[k!])).FirstOrDefault(s => !string.IsNullOrEmpty(s)) ?? id;
        string[] scopes = [];
        string[] fields = string.IsNullOrEmpty(scopeClaim) ? ["scope", "scp", "roles", "permissions"] : [scopeClaim];
        foreach (var k in fields)
        {
            scopes = doc[k] is JsonArray items
                ? items.Select(Text).OfType<string>().Where(s => s.Length > 0).ToArray()
                : Regex.Split(Text(doc[k]) ?? "", @"[\s,]+").Where(s => s.Length > 0).ToArray();
            if (scopes.Length > 0) break;
        }
        return new Principal(id, name, Array.AsReadOnly(scopes));
    }
}

/// <summary>Validate opaque tokens through the configured RFC 7662 endpoint.</summary>
public sealed class IntrospectionAuthenticator
{
    private readonly IntrospectionOptions options;
    private readonly string basic;
    private readonly string provider;

    private static string FormComponent(string value) =>
        Uri.EscapeDataString(value).Replace("%20", "+").Replace("~", "%7E").Replace("%2A", "*");

    /// <summary>Supply client credentials and at least one accepted audience.</summary>
    public IntrospectionAuthenticator(IntrospectionOptions config)
    {
        IdentityDocument.Validate(config.Endpoint, config.TimeoutMs, config.MaxBytes);
        if (!config.AllowAnyAudience && !(config.Audience?.Length > 0) ||
            string.IsNullOrEmpty(config.ClientId) || string.IsNullOrEmpty(config.ClientSecret))
            throw new ArgumentException("Missing client credentials or audience");
        options = config with { Audience = config.Audience?.ToArray(), ClientSecret = "" };
        if (config.Namespace != null && string.IsNullOrWhiteSpace(config.Namespace))
            throw new ArgumentException("Supply a non-empty introspection namespace.");
        provider = WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.UTF8.GetBytes(config.Namespace ?? config.Endpoint)));
        basic = Convert.ToBase64String(Encoding.ASCII.GetBytes(
            FormComponent(config.ClientId) + ":" + FormComponent(config.ClientSecret)));
    }

    /// <summary>Request hook for GatewayOptions.Authenticators.</summary>
    public ValueTask<Principal?> AuthenticateAsync(HttpContext context) =>
        VerifyAsync(AgentGateway.Credential(context), context.RequestAborted);

    /// <summary>Returns null on inactive tokens or an explicit credential rejection.</summary>
    /// <exception cref="IdentityProviderUnavailableException">The provider timed out, throttled or failed.</exception>
    public async ValueTask<Principal?> VerifyAsync(string token, CancellationToken cancellation = default)
    {
        if (string.IsNullOrEmpty(token)) return null;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, options.Endpoint);
            request.Headers.Authorization = new AuthenticationHeaderValue("Basic", basic);
            request.Content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["token"] = token,
                ["token_type_hint"] = "access_token"
            });
            var doc = await IdentityDocument.ReadAsync(request, options.Client, options.TimeoutMs, options.MaxBytes, cancellation);
            if ((bool?)doc["active"] != true || !options.AllowAnyAudience &&
                !IdentityDocument.Audience(doc["aud"], options.Audience!)) return null;
            // Never collapse a user token with malformed identity claims into a client principal.
            var (kind, field) = doc.ContainsKey("sub") ? ("user", "sub")
                : doc.ContainsKey("username") ? ("username", "username") : ("client", "client_id");
            var id = IdentityDocument.Text(doc[field]);
            if (string.IsNullOrWhiteSpace(id)) return null;
            return IdentityDocument.Map(doc, $"introspect-{kind}:{provider}:{id}", options.NameClaim, options.ScopesClaim);
        }
        catch (HttpRequestException ex) when (!cancellation.IsCancellationRequested &&
            (ex.StatusCode == null || (int)ex.StatusCode == 429 || (int)ex.StatusCode >= 500))
        { throw new IdentityProviderUnavailableException(); }
        catch (Exception ex) when (!cancellation.IsCancellationRequested && ex is IOException or OperationCanceledException)
        { throw new IdentityProviderUnavailableException(); }
        catch (Exception) when (!cancellation.IsCancellationRequested) { return null; }
    }
}

/// <summary>The configured identity provider could not respond. Retry with the same credential later.</summary>
public sealed class IdentityProviderUnavailableException() : Exception("The identity provider is temporarily unavailable.");

/// <summary>Asymmetric JWT verification and bounded key rotation using host-configured keys.</summary>
public sealed class JwtAuthenticator
{
    private static readonly string[] Algorithms =
        ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];
    private readonly JwtOptions options;
    private readonly Lock sync = new();
    private readonly JsonObject[]? inline;
    private JsonObject[] cached = [];
    private long until, retry, refresh;
    private Task<JsonObject[]>? pending;

    /// <summary>Use one instance per issuer across requests to share in-flight key fetches.</summary>
    public JwtAuthenticator(JwtOptions config)
    {
        if (string.IsNullOrEmpty(config.Issuer) || !config.AllowAnyAudience && !(config.Audience?.Length > 0)
            || config.ClockToleranceSeconds < 0 || config.JwksCacheMs < 0 || config.JwksRefreshCooldownMs < 0)
            throw new ArgumentException("Supply an issuer, audience and valid timing options");
        if (config.Jwks != null) inline = Keys(config.Jwks.DeepClone().AsObject());
        else IdentityDocument.Validate(config.JwksUri, config.JwksTimeoutMs, config.JwksMaxBytes);
        options = config with
        {
            Audience = config.Audience?.ToArray(),
            Jwks = null,
            Algorithms = (config.Algorithms ?? Algorithms).Intersect(Algorithms).ToArray()
        };
    }

    private static JsonObject[] Keys(JsonObject value) => value["keys"]!.AsArray().Select(k =>
        IdentityDocument.Text(k?["kty"]) is { Length: > 0 } ? k!.AsObject() : throw new InvalidDataException()).ToArray();

    private async Task<JsonObject[]> FetchAsync()
    {
        // Publish the pending task before any synchronous completion.
        await Task.Yield();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, options.JwksUri);
            var doc = await IdentityDocument.ReadAsync(req, options.Client, options.JwksTimeoutMs,
                options.JwksMaxBytes, CancellationToken.None);
            var keys = Keys(doc);
            lock (sync)
            {
                cached = keys;
                until = Environment.TickCount64 + options.JwksCacheMs;
                retry = 0;
                return cached;
            }
        }
        catch
        {
            lock (sync)
            {
                var now = Environment.TickCount64;
                retry = now + Math.Clamp(options.JwksRefreshCooldownMs, 1000, 5000);
                if (now < until) return cached;
                throw new IdentityProviderUnavailableException();
            }
        }
        finally { lock (sync) pending = null; }
    }

    private Task<JsonObject[]> Lookup(string? kid)
    {
        if (inline != null) return Task.FromResult(inline);
        lock (sync)
        {
            var now = Environment.TickCount64;
            var fresh = now < until;
            if (fresh && (kid == null || cached.Any(k => IdentityDocument.Text(k["kid"]) == kid)))
                return Task.FromResult(cached);
            if (pending != null) return pending;
            if (now < retry || fresh && now < refresh) return fresh ? Task.FromResult(cached)
                : Task.FromException<JsonObject[]>(new IdentityProviderUnavailableException());
            if (fresh) refresh = now + options.JwksRefreshCooldownMs;
            return pending = FetchAsync();
        }
    }

    private bool Valid(JsonObject c)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var skew = options.ClockToleranceSeconds;
        if (IdentityDocument.Text(c["iss"]) != options.Issuer || string.IsNullOrEmpty(IdentityDocument.Text(c["sub"])) ||
            !options.AllowAnyAudience && !IdentityDocument.Audience(c["aud"], options.Audience!)) return false;
        if ((double?)c["exp"] is not double exp || !double.IsFinite(exp) || exp + skew <= now) return false;
        return !c.ContainsKey("nbf") || (double?)c["nbf"] is double nbf && double.IsFinite(nbf) && nbf - skew <= now;
    }

    internal static bool Compatible(JsonObject key, string alg, string? kid)
    {
        if (kid != null && IdentityDocument.Text(key["kid"]) != kid ||
            key.ContainsKey("alg") && IdentityDocument.Text(key["alg"]) != alg ||
            key.ContainsKey("use") && IdentityDocument.Text(key["use"]) != "sig" ||
            key.ContainsKey("key_ops") && (key["key_ops"] is not JsonArray ops ||
                !ops.Any(x => IdentityDocument.Text(x) == "verify"))) return false;
        var curve = IdentityDocument.Text(key["crv"]);
        var kind = IdentityDocument.Text(key["kty"]);
        return alg switch
        {
            "EdDSA" => kind == "OKP" && curve == "Ed25519",
            "ES256" => kind == "EC" && curve == "P-256",
            "ES384" => kind == "EC" && curve == "P-384",
            "ES512" => kind == "EC" && curve == "P-521",
            _ => kind == "RSA" && Algorithms.Contains(alg)
        };
    }

    internal static bool VerifySignature(string alg, JsonObject key, byte[] input, byte[] signature)
    {
        if (alg == "EdDSA")
        {
            var raw = WebEncoders.Base64UrlDecode((string)key["x"]!);
            if (raw.Length != 32 || signature.Length != 64) return false;
            var signer = new Ed25519Signer();
            signer.Init(false, new Ed25519PublicKeyParameters(raw, 0));
            signer.BlockUpdate(input, 0, input.Length);
            return signer.VerifySignature(signature);
        }
        var factory = CryptoProviderFactory.Default;
        var provider = factory.CreateForVerifying(new JsonWebKey(key.ToJsonString()), alg, false);
        try { return provider.Verify(input, signature); }
        finally { factory.ReleaseSignatureProvider(provider); }
    }

    /// <summary>Request hook for GatewayOptions.Authenticators.</summary>
    public ValueTask<Principal?> AuthenticateAsync(HttpContext context) =>
        VerifyAsync(AgentGateway.Credential(context), context.RequestAborted);

    /// <summary>Return an identity only after signature and claim checks succeed.</summary>
    /// <exception cref="IdentityProviderUnavailableException">The signing key provider failed and no fresh keys are available.</exception>
    public async ValueTask<Principal?> VerifyAsync(string token, CancellationToken cancellation = default)
    {
        try
        {
            var parts = token.Split('.');
            if (parts.Length != 3 || parts.Any(p => p.Length == 0 || p.Any(c => !char.IsAsciiLetterOrDigit(c)
                    && c is not ('-' or '_')))) return null;
            var header = JsonNode.Parse(WebEncoders.Base64UrlDecode(parts[0]))!.AsObject();
            var alg = IdentityDocument.Text(header["alg"]);
            var kid = IdentityDocument.Text(header["kid"]);
            if (alg == null || !options.Algorithms!.Contains(alg) || header.ContainsKey("crit")
                || header.ContainsKey("kid") && string.IsNullOrEmpty(kid)) return null;
            var claims = JsonNode.Parse(WebEncoders.Base64UrlDecode(parts[1]))!.AsObject();
            if (!Valid(claims)) return null;
            var signed = Encoding.ASCII.GetBytes(parts[0] + "." + parts[1]);
            var signature = WebEncoders.Base64UrlDecode(parts[2]);
            foreach (var key in await Lookup(kid).WaitAsync(cancellation))
            {
                if (!Compatible(key, alg, kid)) continue;
                try
                {
                    if (VerifySignature(alg, key, signed, signature) && Valid(claims))
                        return IdentityDocument.Map(claims, $"jwt:{options.Issuer}#{(string?)claims["sub"]}",
                            options.NameClaim, options.ScopesClaim);
                }
                catch (Exception) when (!cancellation.IsCancellationRequested) { }
            }
        }
        catch (IdentityProviderUnavailableException) { throw; }
        catch (Exception) when (!cancellation.IsCancellationRequested) { }
        return null;
    }
}

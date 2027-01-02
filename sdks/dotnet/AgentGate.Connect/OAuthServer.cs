using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Primitives;
using System.Buffers.Binary;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Validate a signed-in person and ask for consent to the requested scopes.</summary>
public sealed record OAuthAuthorization(string ClientId, string? ClientName, string RedirectUri, string[] Scopes, HttpContext Context);
/// <summary>Respond with a login page, deny, or grant a subset. Omit Subject for a grant that cannot refresh.</summary>
public sealed record OAuthDecision(bool Allow = false, string? Subject = null, string[]? Scopes = null, RequestDelegate? Response = null);
/// <summary>The host must recheck that this subject can still use all listed scopes.</summary>
public sealed record OAuthRefresh(string ClientId, string Subject, string[] Scopes);
/// <summary>Public clients use code + S256. Client metadata URLs are off by default.
/// Supply an atomic shared Store when multiple workers serve this issuer.</summary>
public sealed record OAuthOptions(IStateStore? Store = null, string? Issuer = null,
    Func<OAuthAuthorization, CancellationToken, ValueTask<OAuthDecision>>? OnAuthorize = null,
    Func<OAuthRefresh, CancellationToken, ValueTask<bool>>? OnRefresh = null,
    long CodeTtlMs = 300_000, long AccessTokenTtlMs = 3_600_000, long RefreshTokenTtlMs = 2_592_000_000,
    long? RefreshFamilyTtlMs = null, bool AllowWildcardScope = false, bool AllowClientMetadataDocuments = false,
    string[]? ClientMetadataHosts = null, Func<string, CancellationToken, ValueTask<JsonObject?>>? FetchMetadata = null);

/// <summary>Public OAuth authorization server. Create one instance per gateway.</summary>
public sealed class OAuthServer : IAuthorizationServer
{
    internal const string ProtectedPath = "/.well-known/oauth-protected-resource";
    internal const string MetadataPath = "/.well-known/oauth-authorization-server";
    private const long Day = 86_400_000;
    private readonly IStateStore store;
    private readonly OAuthOptions options;
    internal bool WildcardScope => options.AllowWildcardScope;
    private readonly long familyTtl;
    private string prefix = "";
    private AgentGateway? owner;
    private AgentGateway Gateway => owner ?? throw new InvalidOperationException("Mount the OAuth server first.");
    private string[] audience = [];
    /// <summary>Issuer used in metadata and to isolate state. Defaults to the gateway's base URL.</summary>
    public string Issuer { get; private set; } = "";
    /// <summary>Protected resources. Defaults to the issuer.</summary>
    public IReadOnlyList<string> Audience => Array.AsReadOnly(audience);

    /// <summary>Use zero for RefreshTokenTtlMs to disable refresh tokens.</summary>
    public OAuthServer(OAuthOptions? config = null)
    {
        options = (config ?? new()) with { ClientMetadataHosts = config?.ClientMetadataHosts?.ToArray() };
        store = options.Store ?? new MemoryStore(pruneInterval: TimeSpan.Zero);
        if (!store.TakeIsAtomic) throw new ArgumentException("OAuth requires atomic consumption.");
        familyTtl = options.RefreshFamilyTtlMs ?? options.RefreshTokenTtlMs;
        if (options.CodeTtlMs <= 0 || options.AccessTokenTtlMs <= 0 || options.RefreshTokenTtlMs < 0 ||
            familyTtl < 0 || familyTtl == 0 && options.RefreshTokenTtlMs > 0)
            throw new ArgumentException("Invalid OAuth lifetime.");
    }

    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private static string RandomId(string prefix = "") => prefix + WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
    private static string Hash(string raw) => WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.UTF8.GetBytes(raw)));
    private static bool Same(string left, string right) =>
        CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(left), Encoding.UTF8.GetBytes(right));
    private static string[] Strings(JsonNode? node) =>
        node is JsonArray array ? array.OfType<JsonValue>().Where(j => j.TryGetValue<string>(out _)).Select(v => (string)v!).ToArray() : [];
    private static JsonNode ArrayOf(string[] values) => JsonSerializer.SerializeToNode(values)!;
    private static string Text(JsonNode? node) => node is JsonValue v && v.TryGetValue<string>(out var s) ? s : "";
    private static long Expires(JsonObject row) => (long)row["expiresAt"]!;
    private string Key(string kind, string id) => prefix + "grants2:" + kind + ":" + Hash(id);
    private static string Param(Dictionary<string, StringValues> q, string name) => q.GetValueOrDefault(name).FirstOrDefault() ?? "";
    private bool CanRefresh(JsonNode? who = null) => options.RefreshTokenTtlMs > 0 &&
        (options.OnAuthorize == null || options.OnRefresh != null) && Text(who?["kind"]) != "grant";
    private JsonArray Grants() => CanRefresh() ? new("authorization_code", "refresh_token") : new("authorization_code");

    /// <inheritdoc/>
    public void Mount(AgentGateway gateway)
    {
        if (Interlocked.CompareExchange(ref owner, gateway, null) != null)
            throw new InvalidOperationException("Use a separate OAuth server per gateway.");
        Issuer = (options.Issuer ?? gateway.DefaultOAuthIssuer).TrimEnd('/');
        prefix = "oauth:" + Hash(Issuer) + ":";
        audience = gateway.Audience.Select(u => u.TrimEnd('/')).ToArray();
        if (audience.Length == 0) audience = [Issuer];
        gateway.Route("GET", MetadataPath, (h, _) => AgentGateway.JsonAsync(h, AuthorizationServerMetadata()))
            .Route("GET", ProtectedPath, (h, _) => AgentGateway.JsonAsync(h, ProtectedResourceMetadata()))
            .Route("POST", "/oauth/register", (h, _) => RegisterAsync(h))
            .Route("GET", "/oauth/authorize", (h, _) => AuthorizeAsync(h))
            .Route("POST", "/oauth/token", (h, _) => TokenAsync(h));
    }

    /// <summary>Scope names declared by the configured keys.</summary>
    public string[] SupportedScopes()
    {
        var scopes = Gateway.StaticKeys.SelectMany(k => k.Identity.Scopes).Distinct().ToArray();
        return scopes.Length == 0 ? ["*"] : scopes;
    }
    /// <summary>Authorization server metadata for this mount.</summary>
    public JsonObject AuthorizationServerMetadata() => new()
    {
        ["issuer"] = Issuer,
        ["authorization_endpoint"] = Gateway.Absolute("/oauth/authorize"),
        ["token_endpoint"] = Gateway.Absolute("/oauth/token"),
        ["registration_endpoint"] = Gateway.Absolute("/oauth/register"),
        ["response_types_supported"] = new JsonArray("code"),
        ["grant_types_supported"] = Grants(),
        ["code_challenge_methods_supported"] = new JsonArray("S256"),
        ["token_endpoint_auth_methods_supported"] = new JsonArray("none"),
        ["scopes_supported"] = ArrayOf(SupportedScopes())
    };
    /// <summary>Protected resource metadata for this mount.</summary>
    public JsonObject ProtectedResourceMetadata() => new()
    {
        ["resource"] = audience[0],
        ["authorization_servers"] = new JsonArray(Issuer),
        ["bearer_methods_supported"] = new JsonArray("header"),
        ["scopes_supported"] = ArrayOf(SupportedScopes())
    };

    /// <inheritdoc/>
    public async ValueTask<Principal?> VerifyAsync(string token, CancellationToken cancellation = default)
    {
        if (!token.StartsWith("agt_", StringComparison.Ordinal) ||
            await store.GetAsync(Key("access", token), cancellation) is not JsonObject access ||
            !Strings(access["audience"]).Intersect(audience).Any() ||
            await store.GetAsync(Key("family", Text(access["family"])), cancellation) is not JsonObject grant ||
            Math.Min(Expires(grant), Expires(access)) <= Now) return null;
        var who = grant["approver"]!;
        var id = "oauth:" + Hash(Arguments.StableStringify(new JsonArray(Issuer, Text(grant["clientId"]), Text(who["kind"]), Text(who["id"]))));
        return new Principal(id, id, Strings(grant["scopes"]));
    }

    private static Task Error(HttpContext h, string code, string? detail = null)
    {
        var body = new JsonObject { ["error"] = code };
        if (detail != null) body["error_description"] = detail;
        if (code == "invalid_client") h.Response.Headers.WWWAuthenticate = "Basic realm=\"agentgate\"";
        if (code == "temporarily_unavailable") h.Response.Headers.RetryAfter = "1";
        return AgentGateway.JsonAsync(h, body, code switch
        {
            "invalid_client" => 401,
            "temporarily_unavailable" => 503,
            _ => 400
        });
    }

    private static string[]? Redirects(JsonObject? doc)
    {
        var uris = Strings(doc?["redirect_uris"]);
        if (uris.Length is < 1 or > 5 || doc?["redirect_uris"] is not JsonArray items || uris.Length != items.Count)
            return null;
        foreach (var raw in uris)
        {
            if (raw.Length > 2048 || raw.Any(c => c <= ' ' || c == '\\' || c == '#') ||
                !Uri.TryCreate(raw, UriKind.Absolute, out var uri) || uri.Host.Length == 0 || uri.Port == 0 ||
                uri.UserInfo.Length != 0 || !(uri.Scheme == "https" ||
                    uri.Scheme == "http" && uri.Host is "127.0.0.1" or "[::1]" or "localhost") ||
                uri.IdnHost.Length == 0)
                return null;
        }
        return uris;
    }

    private JsonObject Client(JsonObject doc, string id, string[] uris)
    {
        JsonObject client = new()
        {
            ["client_id"] = id,
            ["redirect_uris"] = ArrayOf(uris),
            ["token_endpoint_auth_method"] = "none",
            ["grant_types"] = Grants(),
            ["response_types"] = new JsonArray("code")
        };
        if (doc["client_name"] is JsonValue name && name.TryGetValue<string>(out var text))
            client["client_name"] = text;
        return client;
    }

    private async Task RegisterAsync(HttpContext h)
    {
        var ct = h.RequestAborted;
        h.Response.Headers.CacheControl = "no-store";
        JsonObject doc;
        string[] uris;
        try
        {
            if (h.Request.Body.Length > 65536 || await AgentGateway.ReadJsonAsync(h.Request.Body, ct) is not JsonObject value ||
                value.ContainsKey("client_name") && (IdentityDocument.Text(value["client_name"]) is not string name ||
                    name.EnumerateRunes().Take(201).Count() > 200))
            { await Error(h, "invalid_client_metadata"); return; }
            if (Redirects(value) is not { } redirects) { await Error(h, "invalid_redirect_uri"); return; }
            doc = value;
            uris = redirects;
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or ArgumentException or UriFormatException)
        { await Error(h, "invalid_client_metadata"); return; }
        var slot = await store.IncrAsync(prefix + "registrations", token: ct) % 1000;
        var client = Client(doc, RandomId($"agc_{slot}_"), uris);
        client["registeredAt"] = Now;
        if (!await store.AddAsync(prefix + "client:" + slot, client, TimeSpan.FromDays(1), ct))
        {
            h.Response.Headers.RetryAfter = "60";
            await AgentGateway.JsonAsync(h, new JsonObject { ["error"] = "temporarily_unavailable" }, 429);
            return;
        }
        client.Remove("registeredAt");
        await AgentGateway.JsonAsync(h, client, 201);
    }

    private bool AllowedDocument(string raw)
    {
        if (!options.AllowClientMetadataDocuments || raw.Contains('#') || raw.Contains('\\') ||
            !Uri.TryCreate(raw, UriKind.Absolute, out var u) || u is not { Scheme: "https", UserInfo.Length: 0 }) return false;
        var host = u.IdnHost.TrimEnd('.').ToLowerInvariant();
        return host is not ("" or "localhost") && !host.Contains('%') &&
            !host.EndsWith(".localhost", StringComparison.Ordinal) && !host.EndsWith(".local", StringComparison.Ordinal) &&
            (options.ClientMetadataHosts == null || options.ClientMetadataHosts.Contains(host, StringComparer.OrdinalIgnoreCase)) &&
            (!IPAddress.TryParse(host, out var ip) || PublicHttps.Allowed(ip));
    }

    private async Task<JsonObject?> FetchAsync(string id, CancellationToken ct)
    {
        using var timer = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timer.CancelAfter(TimeSpan.FromSeconds(5));
        try
        {
            if (options.FetchMetadata != null)
            {
                var supplied = await options.FetchMetadata(id, timer.Token).AsTask().WaitAsync(timer.Token);
                return supplied != null && Encoding.UTF8.GetByteCount(supplied.ToJsonString()) <= 65536 ? supplied : null;
            }
            using var client = PublicHttps.Create();
            client.MaxResponseContentBufferSize = 65536;
            using var req = new HttpRequestMessage(HttpMethod.Get, id);
            req.Headers.Accept.ParseAdd("application/json");
            using var response = await client.SendAsync(req, HttpCompletionOption.ResponseContentRead, timer.Token);
            response.EnsureSuccessStatusCode();
            return JsonNode.Parse(await response.Content.ReadAsByteArrayAsync(timer.Token)) as JsonObject;
        }
        catch (Exception) when (!ct.IsCancellationRequested) { return null; }
    }

    private async Task<(string Key, JsonObject? Client, string? Error)> LookupAsync(string id, CancellationToken ct, bool refreshing = false)
    {
        var match = Regex.Match(id, @"\Aagc_([0-9]{1,3})_", RegexOptions.NonBacktracking);
        string key;
        if (match.Success) key = prefix + "client:" + int.Parse(match.Groups[1].Value);
        else if (AllowedDocument(id))
            key = prefix + "metadata:" + (BinaryPrimitives.ReadUInt32BigEndian(SHA256.HashData(Encoding.UTF8.GetBytes(id))) % 1000);
        else return ("", null, "invalid_client");
        if (await store.GetAsync(key, ct) is JsonObject found && Text(found["client_id"]) == id &&
            (long)found["registeredAt"]! + Day > Now) return (key, found, null);
        if (match.Success) return ("", null, "invalid_client");
        if (await FetchAsync(id, ct) is not { } doc)
            return ("", null, refreshing ? "temporarily_unavailable" : "invalid_client");
        if (Text(doc["client_id"]) != id) return ("", null, "invalid_client");
        if (Redirects(doc) is not { } uris) return ("", null, "invalid_redirect_uri");
        var client = Client(doc, id, uris);
        client["registeredAt"] = Now;
        await store.SetAsync(key, client, TimeSpan.FromDays(1), ct);
        return (key, client, null);
    }

    private string[]? Binding(Dictionary<string, StringValues> q, JsonNode? allowed = null)
    {
        var resources = q.GetValueOrDefault("resource").Select(x => (x ?? "").TrimEnd('/')).ToArray();
        var prior = allowed != null ? Strings(allowed) : audience;
        if (resources.Any(r => !audience.Contains(r) || !prior.Contains(r))) return null;
        return resources.Length > 0 ? resources : prior;
    }

    private async Task AuthorizeAsync(HttpContext h)
    {
        h.Response.Headers.CacheControl = "no-store";
        var ct = h.RequestAborted;
        var q = QueryHelpers.ParseQuery(h.Request.QueryString.Value);
        var clientId = Param(q, "client_id");
        var (key, client, error) = await LookupAsync(clientId, ct);
        if (client == null) { await Error(h, error!); return; }
        var uri = Param(q, "redirect_uri");
        if (!Strings(client["redirect_uris"]).Contains(uri)) { await Error(h, "invalid_request"); return; }
        var used = Hash(Arguments.StableStringify(new JsonArray(clientId, client["registeredAt"]!.DeepClone(),
            client["redirect_uris"]!.DeepClone())));

        void Redirect(string name, string value)
        {
            var target = new Uri(uri);
            var host = target.HostNameType == UriHostNameType.IPv6 ? target.Host : target.IdnHost;
            var port = target.IsDefaultPort ? "" : ":" + target.Port;
            var callback = $"{target.Scheme}://{host}{port}{target.AbsolutePath}";
            // Retain query order, repeated keys, bare flags and escape spelling.
            // ParseQuery would conflate keys and treat plus signs as spaces.
            var query = uri.IndexOf('?');
            if (query >= 0 && query + 1 < uri.Length)
            {
                var suffix = new StringBuilder();
                foreach (var rune in uri.AsSpan(query).EnumerateRunes())
                    suffix.Append(rune.IsAscii ? rune.ToString() : Uri.EscapeDataString(rune.ToString()));
                callback += suffix;
            }
            var fields = new Dictionary<string, string?> { [name] = value };
            if (q.ContainsKey("state")) fields["state"] = Param(q, "state");
            h.Response.Redirect(QueryHelpers.AddQueryString(callback, fields));
        }
        async Task Deny(string reason)
        {
            if (Text(await store.GetAsync(key + ":used", ct)) == used) { Redirect("error", reason); return; }
            h.Response.ContentType = "text/html; charset=utf-8";
            h.Response.StatusCode = 400;
            await h.Response.WriteAsync("<!doctype html><title>Authorization error</title><h1>Authorization error</h1><p>" +
                WebUtility.HtmlEncode(reason) + "</p>", ct);
        }
        if (Param(q, "response_type") != "code") { await Deny("unsupported_response_type"); return; }
        var challenge = Param(q, "code_challenge");
        if (challenge.Length == 0 || Param(q, "code_challenge_method") != "S256") { await Deny("invalid_request"); return; }
        if (Binding(q) is not { } resources) { await Deny("invalid_target"); return; }
        var supported = SupportedScopes();
        var scopes = (q.ContainsKey("scope") ? Param(q, "scope").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries) : supported)
            .Where(s => supported.Contains(s) && (s != "*" || options.AllowWildcardScope)).ToArray();
        JsonObject who;
        if (options.OnAuthorize != null)
        {
            var decision = await options.OnAuthorize(new(clientId, (string?)client["client_name"], uri, [.. scopes], h), ct);
            if (decision.Response != null) { await decision.Response(h); return; }
            if (!decision.Allow || decision.Subject != null && string.IsNullOrWhiteSpace(decision.Subject))
            { await Deny("access_denied"); return; }
            if (decision.Scopes != null) scopes = scopes.Where(decision.Scopes.Contains).ToArray();
            who = decision.Subject == null ? new() { ["kind"] = "grant", ["id"] = RandomId() } :
                new() { ["kind"] = "subject", ["id"] = decision.Subject };
        }
        else
        {
            if (Gateway.StaticKeys.Count == 0) { await Deny("access_denied"); return; }
            var hash = SHA256.HashData(Encoding.UTF8.GetBytes(AgentGateway.Credential(h)));
            var person = Gateway.StaticKeys.FirstOrDefault(k => CryptographicOperations.FixedTimeEquals(hash, k.Hash)).Identity;
            if (person == null)
            {
                h.Response.Headers.WWWAuthenticate = $"Bearer realm=\"agentgate\", resource_metadata=\"{Gateway.Absolute(ProtectedPath)}\"";
                await AgentGateway.JsonAsync(h, new JsonObject { ["error"] = "unauthorized" }, 401);
                return;
            }
            if (!person.Has(scopes)) { await Deny("invalid_scope"); return; }
            who = new() { ["kind"] = "key", ["id"] = WebEncoders.Base64UrlEncode(hash) };
        }
        if (scopes.Length == 0) { await Deny("invalid_scope"); return; }
        var code = RandomId("agcode_");
        await store.SetAsync(Key("code", code), new JsonObject
        {
            ["clientId"] = clientId,
            ["redirectUri"] = uri,
            ["approver"] = who,
            ["codeChallenge"] = challenge,
            ["scopes"] = ArrayOf(scopes),
            ["audience"] = ArrayOf(resources),
            ["expiresAt"] = Now + options.CodeTtlMs
        }, TimeSpan.FromMilliseconds(options.CodeTtlMs), ct);
        var left = (long)client["registeredAt"]! + Day - Now;
        if (left > 0) await store.SetAsync(key + ":used", used, TimeSpan.FromMilliseconds(left), ct);
        Redirect("code", code);
    }

    private async ValueTask<bool> AuthorizedAsync(JsonObject grant, bool rotating, CancellationToken ct,
        JsonObject? client = null)
    {
        var id = Text(grant["clientId"]);
        if (!rotating) client = (await LookupAsync(id, ct)).Client;
        if (client == null || !Strings(client["redirect_uris"]).Contains(Text(grant["redirectUri"]))) return false;
        var scopes = Strings(grant["scopes"]);
        var supported = SupportedScopes();
        if (scopes.Length == 0 || scopes.Any(s => !supported.Contains(s) || s == "*" && !options.AllowWildcardScope)) return false;
        var who = grant["approver"]!;
        var subject = Text(who["id"]);
        if (Text(who["kind"]) == "key")
            return options.OnAuthorize == null && Gateway.StaticKeys.Any(k =>
                Same(WebEncoders.Base64UrlEncode(k.Hash), subject) && k.Identity.Has(scopes));
        if (options.OnAuthorize == null) return false;
        return !rotating || (options.OnRefresh != null && Text(who["kind"]) == "subject" &&
            await options.OnRefresh(new(id, subject, scopes), ct));
    }

    private async Task TokenAsync(HttpContext h)
    {
        var ct = h.RequestAborted;
        h.Response.Headers.CacheControl = "no-store";
        if (!string.Equals(h.Request.ContentType?.Split(';')[0].Trim(), "application/x-www-form-urlencoded", StringComparison.OrdinalIgnoreCase))
        { await Error(h, "invalid_request"); return; }
        using var reader = new StreamReader(h.Request.Body, Encoding.UTF8, leaveOpen: true);
        var fields = QueryHelpers.ParseQuery(await reader.ReadToEndAsync(ct));
        var client = Param(fields, "client_id");
        string family;
        string[]? bound;
        JsonObject grant;
        switch (Param(fields, "grant_type"))
        {
            case "authorization_code":
                var verifier = Param(fields, "code_verifier");
                if (await store.TakeAsync(Key("code", Param(fields, "code")), ct) is not JsonObject code ||
                    code["approver"] == null || Expires(code) <= Now || client != Text(code["clientId"]) ||
                    Param(fields, "redirect_uri") != Text(code["redirectUri"]) || verifier.Length is < 43 or > 128 ||
                    !Same(Hash(verifier), Text(code["codeChallenge"])))
                { await Error(h, "invalid_grant"); return; }
                bound = Binding(fields, code["audience"]);
                if (bound == null) { await Error(h, "invalid_target"); return; }
                if (!await AuthorizedAsync(code, false, ct) || Expires(code) <= Now) { await Error(h, "invalid_grant"); return; }
                family = RandomId();
                var lifetime = CanRefresh(code["approver"]) ? familyTtl : options.AccessTokenTtlMs;
                grant = new() { ["expiresAt"] = Now + lifetime };
                foreach (var k in new[] { "clientId", "redirectUri", "approver", "scopes" }) grant[k] = code[k]?.DeepClone();
                await store.SetAsync(Key("family", family), grant, TimeSpan.FromMilliseconds(lifetime), ct);
                break;
            case "refresh_token":
                var ticket = Param(fields, "refresh_token");
                if (await store.GetAsync(Key("refresh", ticket), ct) is not JsonObject link ||
                    (family = Text(link["family"])).Length == 0 ||
                    await store.GetAsync(Key("family", family), ct) is not JsonObject current || Expires(current) <= Now)
                { await Error(h, "invalid_grant"); return; }
                grant = current;
                // Reject correctable request errors and provider outages before consuming the ticket.
                if (client != Text(grant["clientId"])) { await Error(h, "invalid_grant"); return; }
                bound = Binding(fields, link["audience"]);
                if (bound == null) { await Error(h, "invalid_target"); return; }
                var (_, metadata, error) = await LookupAsync(client, ct, refreshing: true);
                if (error == "temporarily_unavailable") { await Error(h, error); return; }
                if (await store.TakeAsync(Key("redeem", ticket), ct) == null || !CanRefresh(grant["approver"]) ||
                    Expires(link) <= Now || !await AuthorizedAsync(grant, true, ct, metadata))
                {
                    // A replay revokes the family, including any concurrently issued child.
                    await store.DeleteAsync(Key("family", family), CancellationToken.None);
                    await Error(h, "invalid_grant"); return;
                }
                break;
            default: await Error(h, "unsupported_grant_type"); return;
        }
        var now = Now;
        var left = Expires(grant) - now;
        if (left <= 0) { await Error(h, "invalid_grant"); return; }
        var ttl = Math.Min(options.AccessTokenTtlMs, left);
        var access = RandomId("agt_");
        JsonObject Link(long ms) => new() { ["family"] = family, ["audience"] = ArrayOf(bound), ["expiresAt"] = now + ms };
        await store.SetAsync(Key("access", access), Link(ttl), TimeSpan.FromMilliseconds(ttl), ct);
        var result = new JsonObject
        {
            ["access_token"] = access,
            ["token_type"] = "Bearer",
            ["expires_in"] = ttl / 1000,
            ["scope"] = string.Join(" ", Strings(grant["scopes"]))
        };
        if (CanRefresh(grant["approver"]))
        {
            var refresh = RandomId("agr_");
            var duration = Math.Min(options.RefreshTokenTtlMs, left);
            await store.SetAsync(Key("refresh", refresh), Link(duration), TimeSpan.FromMilliseconds(left), ct);
            await store.SetAsync(Key("redeem", refresh), true, TimeSpan.FromMilliseconds(duration), ct);
            result["refresh_token"] = refresh;
        }
        h.Response.Headers.Pragma = "no-cache";
        await AgentGateway.JsonAsync(h, result);
    }
}

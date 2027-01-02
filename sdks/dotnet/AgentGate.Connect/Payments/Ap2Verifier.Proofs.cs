using Microsoft.AspNetCore.WebUtilities;
using Microsoft.IdentityModel.Tokens;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

public sealed partial class Ap2Verifier
{
    private static readonly JsonDocumentOptions Strict = new() { AllowDuplicateProperties = false, MaxDepth = 48 };
    private static string B64(byte[] data) => WebEncoders.Base64UrlEncode(data);
    private static byte[] Decode(string part)
    {
        var raw = WebEncoders.Base64UrlDecode(part);
        Require(part.Length != 0 && B64(raw) == part);
        return raw;
    }
    private static string Digest(string text) => B64(SHA256.HashData(Encoding.UTF8.GetBytes(text)));
    private static string? Algorithm(JsonObject? key, bool sign = false)
    {
        if (key is null) return null;
        string? alg = (Txt(key["kty"]), Txt(key["crv"])) switch
        {
            ("EC", "P-256") => "ES256",
            ("OKP", "Ed25519") => "EdDSA",
            ("RSA", _) => "RS256",
            _ => null
        };
        if (alg is null || key.ContainsKey("alg") && Txt(key["alg"]) != alg || key.ContainsKey("use") && Txt(key["use"]) != "sig" ||
           key.ContainsKey("key_ops") && (key["key_ops"] is not JsonArray ops || !ops.Any(v => Txt(v) == (sign ? "sign" : "verify")))) return null;
        return alg;
    }
    // A private RSA JWK encodes integers without leading zero octets.
    // RSAParameters expects fixed-width D and CRT components on .NET.
    private static JsonObject PrepareSigner(JsonObject key)
    {
        var signer = Copy(key);
        try
        {
            if (Txt(signer["kty"]) == "RSA")
            {
                int size = Decode(Txt(signer["n"]) ?? throw Invalid()).Length;
                foreach (var name in new[] { "d", "p", "q", "dp", "dq", "qi" })
                {
                    int width = name == "d" ? size : (size + 1) / 2;
                    var source = Decode(Txt(signer[name]) ?? throw Invalid());
                    var padded = new byte[width];
                    try
                    {
                        Require(source.Length <= width);
                        if (source.Length == width) continue;
                        source.CopyTo(padded, width - source.Length);
                        signer[name] = B64(padded);
                    }
                    finally
                    {
                        CryptographicOperations.ZeroMemory(source);
                        CryptographicOperations.ZeroMemory(padded);
                    }
                }
            }
            // A bad key is an integration error. Find it before accepting
            // a request that will require a signed receipt.
            _ = Sign(new JsonObject { ["purpose"] = "agentgate-signer-check" }, signer);
            return signer;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new Ap2Exception("invalid_receipt", "Invalid receipt signing configuration", ex);
        }
    }

    private static string Sign(JsonObject claims, JsonObject key)
    {
        var alg = Algorithm(key, true) ?? throw Invalid("Key not authorized for receipt signing");
        var header = new JsonObject { ["alg"] = alg, ["typ"] = "JWT" };
        if (Txt(key["kid"]) is string kid) header["kid"] = kid;
        string parts = B64(JsonSerializer.SerializeToUtf8Bytes(header)) + "." + B64(JsonSerializer.SerializeToUtf8Bytes(claims));
        byte[] input = Encoding.ASCII.GetBytes(parts);
        byte[] signature;
        if (alg == "EdDSA")
        {
            var seed = Decode((string)key["d"]!);
            try
            {
                Require(seed.Length == 32);
                var signer = new Ed25519Signer();
                signer.Init(true, new Ed25519PrivateKeyParameters(seed, 0));
                signer.BlockUpdate(input, 0, input.Length);
                signature = signer.GenerateSignature();
            }
            finally { CryptographicOperations.ZeroMemory(seed); }
        }
        else
        {
            var factory = CryptoProviderFactory.Default;
            var provider = factory.CreateForSigning(new JsonWebKey(key.ToJsonString()), alg, false);
            try { signature = provider.Sign(input); }
            finally { factory.ReleaseSignatureProvider(provider); }
        }
        return parts + "." + B64(signature);
    }
    private void VerifyTimes(JsonObject body, bool expiry)
    {
        var now = Clock.GetUtcNow().ToUnixTimeSeconds();
        Require(ClockSkewSeconds >= 0);
        Require(!expiry || body.ContainsKey("exp"));
        Require(!body.ContainsKey("exp") || Integer(body["exp"]) + ClockSkewSeconds >= now,
            "The mandate has expired", "expired");
        foreach (var name in new[] { "nbf", "iat" })
            Require(!body.ContainsKey(name) || Integer(body[name]) <= now + ClockSkewSeconds);
    }

    private JsonObject VerifySignature(string text, IEnumerable<JsonObject> keys, bool expiry = true, bool binding = false)
    {
        Require(text.Length <= 1048576);
        var parts = text.Split('.');
        Require(parts.Length == 3);
        var h = JsonNode.Parse(Decode(parts[0]), documentOptions: Strict)?.AsObject() ?? throw Invalid();
        var body = JsonNode.Parse(Decode(parts[1]), documentOptions: Strict)?.AsObject() ?? throw Invalid();
        var signature = Decode(parts[2]);
        var alg = Txt(h["alg"]) ?? throw Invalid(); var kid = Txt(h["kid"]);
        Require(!h.ContainsKey("crit") && (!h.ContainsKey("b64") || (bool?)h["b64"] == true) &&
                (!binding || Txt(h["typ"]) == "kb+jwt") && (!h.ContainsKey("kid") || !string.IsNullOrEmpty(kid)));
        byte[] input = Encoding.ASCII.GetBytes(parts[0] + "." + parts[1]);
        foreach (var k in keys)
        {
            if (Algorithm(k) != alg || !string.IsNullOrEmpty(kid) && Txt(k["kid"]) is string id && kid != id) continue;
            try { if (!JwtAuthenticator.VerifySignature(alg, k, input, signature)) continue; }
            catch (Exception e) when (e is not OperationCanceledException) { continue; }
            VerifyTimes(body, expiry);
            return body;
        }
        throw Invalid("No trusted key verifies this signature");
    }

    // Resolve each disclosure once at its exact signed slot. Reject unknown
    // or ambiguous claims, including duplicates across nested objects.
    // Omitting a complete alternative in an allowlist can only narrow it.
    // A concealed rule, quantity, or field could change its meaning.
    private enum Slot { Other, Root, Constraints, Constraint, Items, Item, Alternatives }
    private static Slot Field(Slot parent, string name) => (parent, name) switch
    {
        (Slot.Root, "constraints") => Slot.Constraints,
        (Slot.Constraint, "items") => Slot.Items,
        (Slot.Constraint, "allowed") or (Slot.Item, "acceptable_items") => Slot.Alternatives,
        _ => Slot.Other
    };

    private static (JsonObject Claims, bool Missing, bool HiddenRule) Expand(JsonObject root, IEnumerable<string> entries)
    {
        Require(!root.ContainsKey("_sd_alg") || Txt(root["_sd_alg"]) == HashAlgorithm);
        var available = new Dictionary<string, JsonArray>();
        var seen = new HashSet<string>();
        bool missing = false, hiddenRule = false;
        foreach (string encoded in entries)
        {
            var tuple = JsonNode.Parse(Decode(encoded), documentOptions: Strict)?.AsArray() ?? throw Invalid();
            Require(tuple.Count is 2 or 3 && Txt(tuple[0]) is not null && available.TryAdd(Digest(encoded), tuple));
        }
        JsonArray? Take(JsonNode? slot, int size, bool alternative = false)
        {
            string hash = Txt(slot) ?? throw Invalid();
            Require(hash.Length == 43 && Decode(hash).Length == 32 && seen.Add(hash));
            if (!available.Remove(hash, out var tuple))
            {
                missing = true;
                hiddenRule |= !alternative;
                return null;
            }
            Require(tuple.Count == size);
            return tuple;
        }
        JsonNode? Visit(JsonNode? raw, int depth, Slot position)
        {
            Require(depth <= 48);
            if (raw is JsonArray list)
            {
                var result = new JsonArray();
                var child = position switch
                {
                    Slot.Constraints => Slot.Constraint,
                    Slot.Items => Slot.Item,
                    _ => Slot.Other
                };
                foreach (var value in list)
                {
                    if (value is JsonObject m && m.ContainsKey("..."))
                    {
                        Require(m.Count == 1);
                        if (Take(m["..."], 2, position == Slot.Alternatives) is JsonArray pair) result.Add(Visit(pair[1], depth + 1, child));
                    }
                    else result.Add(Visit(value, depth + 1, child));
                }
                return result;
            }
            if (raw is not JsonObject data) return raw?.DeepClone();
            var obj = new JsonObject();
            foreach (var (key, value) in data)
            {
                Require(key != "..." && (depth == 0 || key != "_sd_alg"));
                if (key is not ("_sd" or "_sd_alg")) obj[key] = Visit(value, depth + 1, Field(position, key));
            }
            if (data.ContainsKey("_sd"))
            {
                foreach (var d in data["_sd"]?.AsArray() ?? throw Invalid())
                {
                    if (Take(d, 3) is not JsonArray triple) continue;
                    string k = Txt(triple[1]) ?? throw Invalid();
                    Require(k is not ("..." or "_sd" or "_sd_alg" or "__proto__") && !obj.ContainsKey(k));
                    obj[k] = Visit(triple[2], depth + 1, Field(position, k));
                }
            }
            return obj;
        }
        var claims = Visit(root, 0, Slot.Root)!.AsObject();
        Require(available.Count == 0);
        return (claims, missing, hiddenRule);
    }
    private sealed record Proof(JsonObject Claims, string Binding, string Hash, string IssuerHash, bool Hidden, bool HiddenRule);

    private Proof Presentation(string text, IEnumerable<JsonObject> keys, string audience)
    {
        Require(text.Length <= 1048576);
        var tokens = text.Split('~');
        Require(tokens.Length is >= 2 and <= 258);
        var signed = VerifySignature(tokens[0], keys);
        var (claims, missing, hiddenRule) = Expand(signed, tokens[1..^1]);
        VerifyTimes(claims, expiry: true);
        Require(!claims.ContainsKey("aud") || Txt(claims["aud"]) == audience, "Wrong mandate audience");
        Require(!claims.ContainsKey("delegate_payload"), "Expected a flat mandate presentation");
        Require(tokens[^1].Length == 0 || tokens[^1].Count(ch => ch == '.') == 2);
        return new(claims, tokens[^1], Digest(text[..^tokens[^1].Length]), Digest(tokens[0]), missing, hiddenRule);
    }

    private sealed record Evidence(JsonObject Claims, JsonArray Limits, string Mode, string Hash,
        JsonArray OpenHashes, JsonArray OpenClaimHashes);

    private static void RequireParent(JsonObject claims, string? parent)
    {
        Require(parent == null ? !claims.ContainsKey("sd_hash") : Txt(claims["sd_hash"]) == parent,
            "Mandate delegation does not match its parent");
    }

    private Evidence VerifyEvidence(string kind, string text, JsonObject options)
    {
        var keys = kind == "checkout" ? checkoutKeys : paymentKeys;
        string audience = kind == "checkout" ? MerchantId : "credential-provider";
        string? parent = null;
        JsonObject? holder = null;
        var limits = new JsonArray();
        var hashes = new JsonArray();
        var claimHashes = new JsonArray();
        var fixedTerms = new List<JsonObject>();
        if (options["openMandates"] is JsonNode chain)
        {
            foreach (var open in chain.AsArray())
            {
                var proof = Presentation(Txt(open) ?? throw Invalid(), keys, audience);
                Require(!proof.HiddenRule && proof.Binding.Length == 0 &&
                    Txt(proof.Claims["vct"]) == MandateTypes[kind + "Open"],
                    "Invalid or undisclosed constraints", "unresolved_constraint");
                RequireParent(proof.Claims, parent);
                holder = proof.Claims["cnf"]?["jwk"]?.AsObject() ?? throw Invalid();
                Require(Algorithm(holder) != null);
                // Each next mandate must be signed by the last endorsed key
                // and refer to the exact preceding presentation.
                keys = [holder];
                parent = proof.Hash;
                hashes.Add(parent);
                claimHashes.Add(proof.IssuerHash);
                if (kind == "payment") fixedTerms.Add(proof.Claims);
                if (proof.Claims.ContainsKey("constraints"))
                    foreach (var item in proof.Claims["constraints"]?.AsArray() ?? throw Invalid())
                        limits.Add(item?.DeepClone());
            }
        }
        var closed = Presentation(text, keys, audience);
        var claims = closed.Claims;
        RequireParent(claims, parent);
        Require(Txt(claims["vct"]) == MandateTypes[kind + "Closed"], "Wrong mandate type", "invalid_mandate");
        foreach (var fixedClaims in fixedTerms)
            foreach (var name in new[] { "payment_amount", "payee", "payment_instrument", "pisp", "execution_date" })
                if (fixedClaims.ContainsKey(name))
                    Terms(claims.ContainsKey(name) && JsonNode.DeepEquals(fixedClaims[name], claims[name]));
        if (closed.Binding.Length == 0)
        {
            Require(holder == null && !closed.Hidden && !options.ContainsKey("nonce") &&
                !claims.ContainsKey("cnf") && !claims.ContainsKey("aud"), "Holder proof required");
        }
        else
        {
            var key = holder ?? claims["cnf"]?["jwk"]?.AsObject() ?? throw Invalid();
            var proof = VerifySignature(closed.Binding, [key], binding: true);
            if (holder != null && claims.ContainsKey("cnf"))
            {
                var named = claims["cnf"]?["jwk"]?.AsObject() ?? throw Invalid();
                _ = VerifySignature(closed.Binding, [named], binding: true);
            }
            Require(Txt(proof["sd_hash"]) == closed.Hash && proof.ContainsKey("iat") &&
                Txt(proof["aud"]) == audience && !string.IsNullOrEmpty(Txt(proof["nonce"])) &&
                (!options.ContainsKey("nonce") || Txt(proof["nonce"]) == Txt(options["nonce"])));
        }
        return new(claims, limits, holder != null ? "delegated" : "direct", closed.Hash, hashes, claimHashes);
    }
}

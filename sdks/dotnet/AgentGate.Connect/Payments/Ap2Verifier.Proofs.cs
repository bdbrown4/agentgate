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
    private static readonly JsonDocumentOptions Strict=new(){AllowDuplicateProperties=false,MaxDepth=48};
    private static string B64(byte[] data)=>WebEncoders.Base64UrlEncode(data);
    private static byte[] Decode(string part)
    {
        var raw=WebEncoders.Base64UrlDecode(part);
        Require(part.Length!=0&&B64(raw)==part);
        return raw;
    }
    private static string Digest(string text)=>B64(SHA256.HashData(Encoding.UTF8.GetBytes(text)));
    private static string? Algorithm(JsonObject? key,bool sign=false)
    {
        if(key is null)return null;
        string? alg=(Txt(key["kty"]),Txt(key["crv"])) switch
        {
            ("EC","P-256")=>"ES256",("OKP","Ed25519")=>"EdDSA",("RSA",_)=>"RS256",_=>null
        };
        if(alg is null||key.ContainsKey("alg")&&Txt(key["alg"])!=alg||key.ContainsKey("use")&&Txt(key["use"])!="sig"||
           key.ContainsKey("key_ops")&&(key["key_ops"] is not JsonArray ops||!ops.Any(v=>Txt(v)==(sign?"sign":"verify"))))return null;
        return alg;
    }
    private static string Sign(JsonObject claims,JsonObject key)
    {
        var alg=Algorithm(key,true)??throw Invalid("Key not authorized for receipt signing");
        var header=new JsonObject{["alg"]=alg,["typ"]="JWT"};
        if(Txt(key["kid"]) is string kid)header["kid"]=kid;
        string parts=B64(JsonSerializer.SerializeToUtf8Bytes(header))+"."+B64(JsonSerializer.SerializeToUtf8Bytes(claims));
        byte[] input=Encoding.ASCII.GetBytes(parts);
        byte[] signature;
        if(alg=="EdDSA")
        {
            var seed=Decode((string)key["d"]!);
            try
            {
                Require(seed.Length==32);
                var signer=new Ed25519Signer();
                signer.Init(true,new Ed25519PrivateKeyParameters(seed,0));
                signer.BlockUpdate(input,0,input.Length);
                signature=signer.GenerateSignature();
            }
            finally{CryptographicOperations.ZeroMemory(seed);}
        }
        else
        {
            var factory=CryptoProviderFactory.Default;
            var provider=factory.CreateForSigning(new JsonWebKey(key.ToJsonString()),alg,false);
            try{signature=provider.Sign(input);}
            finally{factory.ReleaseSignatureProvider(provider);}
        }
        return parts+"."+B64(signature);
    }
    private static double Number(JsonNode? n)
    {
        Require(n?.GetValueKind()==JsonValueKind.Number);
        var x=n!.Deserialize<double>();
        Require(double.IsFinite(x));
        return x;
    }
    private JsonObject VerifySignature(string text,IEnumerable<JsonObject> keys,bool expiry=true,bool binding=false)
    {
        Require(text.Length<=1048576);
        var parts=text.Split('.');
        Require(parts.Length==3);
        var h=JsonNode.Parse(Decode(parts[0]),documentOptions:Strict)?.AsObject()??throw Invalid();
        var body=JsonNode.Parse(Decode(parts[1]),documentOptions:Strict)?.AsObject()??throw Invalid();
        var signature=Decode(parts[2]);
        var alg=Txt(h["alg"])??throw Invalid();var kid=Txt(h["kid"]);
        Require(!h.ContainsKey("crit")&&(!h.ContainsKey("b64")||(bool?)h["b64"]==true)&&
                (!binding||Txt(h["typ"])=="kb+jwt")&&(!h.ContainsKey("kid")||!string.IsNullOrEmpty(kid)));
        byte[] input=Encoding.ASCII.GetBytes(parts[0]+"."+parts[1]);
        foreach(var k in keys)
        {
            if(Algorithm(k)!=alg||!string.IsNullOrEmpty(kid)&&Txt(k["kid"]) is string id&&kid!=id)continue;
            try{if(!JwtAuthenticator.VerifySignature(alg,k,input,signature))continue;}
            catch(Exception e)when(e is not OperationCanceledException){continue;}
            var now=Clock.GetUtcNow().ToUnixTimeSeconds();
            Require(!expiry||body.ContainsKey("exp"));
            Require(!body.ContainsKey("exp")||Number(body["exp"])+ClockSkewSeconds>=now,"The mandate has expired","expired");
            foreach(string k2 in new[]{"nbf","iat"})
                Require(!body.ContainsKey(k2)||Number(body[k2])<=now+ClockSkewSeconds);
            return body;
        }
        throw Invalid("No trusted key verifies this signature");
    }

    // Resolve each disclosure once at its exact signed slot. Reject unknown
    // or ambiguous claims, including duplicates across nested objects.
    private static (JsonObject Claims,bool Missing) Expand(JsonObject root,IEnumerable<string> entries)
    {
        Require(!root.ContainsKey("_sd_alg")||Txt(root["_sd_alg"])==HashAlgorithm);
        var available=new Dictionary<string,JsonArray>();
        var seen=new HashSet<string>();
        bool missing=false;
        foreach(string encoded in entries)
        {
            var tuple=JsonNode.Parse(Decode(encoded),documentOptions:Strict)?.AsArray()??throw Invalid();
            Require(tuple.Count is 2 or 3&&Txt(tuple[0]) is not null&&available.TryAdd(Digest(encoded),tuple));
        }
        JsonArray? Take(JsonNode? slot,int size)
        {
            string hash=Txt(slot)??throw Invalid();
            Require(hash.Length==43&&Decode(hash).Length==32&&seen.Add(hash));
            if(!available.Remove(hash,out var tuple)){missing=true;return null;}
            Require(tuple.Count==size);
            return tuple;
        }
        JsonNode? Visit(JsonNode? raw,int depth)
        {
            Require(depth<=48);
            if(raw is JsonArray list)
            {
                var result=new JsonArray();
                foreach(var value in list)
                {
                    if(value is JsonObject m&&m.ContainsKey("..."))
                    {
                        Require(m.Count==1);
                        if(Take(m["..."],2) is JsonArray pair)result.Add(Visit(pair[1],depth+1));
                    }
                    else result.Add(Visit(value,depth+1));
                }
                return result;
            }
            if(raw is not JsonObject data)return raw?.DeepClone();
            var obj=new JsonObject();
            foreach(var (key,value) in data)
            {
                Require(key!="..."&&(depth==0||key!="_sd_alg"));
                if(key is not ("_sd" or "_sd_alg"))obj[key]=Visit(value,depth+1);
            }
            if(data.ContainsKey("_sd"))
            {
                foreach(var d in data["_sd"]?.AsArray()??throw Invalid())
                {
                    if(Take(d,3) is not JsonArray triple)continue;
                    string k=Txt(triple[1])??throw Invalid();
                    Require(k is not ("..." or "_sd" or "_sd_alg" or "__proto__")&&!obj.ContainsKey(k));
                    obj[k]=Visit(triple[2],depth+1);
                }
            }
            return obj;
        }
        var claims=Visit(root,0)!.AsObject();
        Require(available.Count==0);
        return(claims,missing);
    }
    private sealed record Proof(JsonObject Claims,string Binding,string Hash,bool Hidden);
    private Proof Presentation(string text,IEnumerable<JsonObject> keys)
    {
        Require(text.Length<=1048576);
        var tokens=text.Split('~');
        Require(tokens.Length is >=2 and <=258);
        var signed=VerifySignature(tokens[0],keys);
        var (claims,missing)=Expand(signed,tokens[1..^1]);
        Require(tokens[^1].Length==0||tokens[^1].Count(ch=>ch=='.')==2);
        return new(claims,tokens[^1],Digest(text[..^tokens[^1].Length]),missing);
    }
    private sealed record Evidence(JsonObject Claims,JsonArray Limits,string Mode,string Hash);
    private Evidence VerifyEvidence(string kind,string text,JsonObject options)
    {
        var keys=kind=="checkout"?checkoutKeys:paymentKeys;
        List<JsonObject> endorsed=[];
        var limits=new JsonArray();
        if(options["openMandates"] is JsonNode chain)
        {
            foreach(var open in chain.AsArray())
            {
                var proof=Presentation(Txt(open)??throw Invalid(),keys);
                Require(!proof.Hidden&&Txt(proof.Claims["vct"])==MandateTypes[kind+"Open"],"Invalid or undisclosed constraints","unresolved_constraint");
                var key=proof.Claims["cnf"]?["jwk"]?.AsObject()??throw Invalid();
                Require(Algorithm(key)!=null);
                endorsed.Add(key);
                if(proof.Claims.ContainsKey("constraints"))
                {
                    foreach(var item in proof.Claims["constraints"]?.AsArray()??throw Invalid())limits.Add(item?.DeepClone());
                }
            }
        }
        var closed=Presentation(text,keys.Concat(endorsed));
        var claims=closed.Claims;
        Require(Txt(claims["vct"])==MandateTypes[kind+"Closed"],"Wrong mandate type","invalid_mandate");
        if(closed.Binding.Length==0)
        {
            Require(endorsed.Count==0&&!options.ContainsKey("nonce")&&!claims.ContainsKey("cnf")&&!claims.ContainsKey("aud"),"Holder proof required");
        }
        else
        {
            var key=endorsed.LastOrDefault()??claims["cnf"]?["jwk"]?.AsObject()??throw Invalid();
            var proof=VerifySignature(closed.Binding,[key],binding:true);
            Require(Txt(proof["sd_hash"])==closed.Hash&&proof.ContainsKey("iat")&&
                Txt(proof["aud"])==(kind=="checkout"?MerchantId:"credential-provider")&&
                !string.IsNullOrEmpty(Txt(proof["nonce"]))&&(!options.ContainsKey("nonce")||Txt(proof["nonce"])==Txt(options["nonce"])));
        }
        return new(claims,limits,endorsed.Count>0?"delegated":"direct",closed.Hash);
    }
}

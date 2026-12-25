using Microsoft.AspNetCore.WebUtilities;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect.Payments;

/// <summary>Stable MPP error. The exception contains no payment credentials.</summary>
public sealed class MppException(string code,JsonObject? receipt=null):ArgumentException(code)
{
    /// <summary>Interoperable reason code.</summary>
    public string Code{get;}=code;
    /// <summary>Acceptance evidence on a pending or parked delivery.</summary>
    public JsonObject? Receipt{get;}=receipt;
}

/// <summary>Implement using a local adapter for the processor verifying the payment.</summary>
public interface IMppMethod
{
    /// <summary>Name, supported versions and a simulated flag.</summary>
    JsonObject Capabilities();
    /// <summary>Return the acceptance reference or throw on explicit refusal.</summary>
    ValueTask<string> VerifyAsync(JsonObject challenge,JsonObject payload,CancellationToken token);
}

/// <summary>Simulated proofs only. This adapter never settles a payment.</summary>
public sealed class SandboxMppMethod:IMppMethod
{
    private readonly string secret;
    /// <summary>Supply an explicit sandbox secret in production.</summary>
    public SandboxMppMethod(string? secret=null)
    {
        if(string.IsNullOrEmpty(secret)&&Environment.GetEnvironmentVariable("NODE_ENV")=="production")
            throw new ArgumentException("SandboxMppMethod needs an explicit secret in production");
        this.secret=string.IsNullOrEmpty(secret)?"mpp-sandbox-secret":secret;
    }
    /// <inheritdoc/>
    public JsonObject Capabilities()=>new(){["name"]="sandbox",["versions"]=new JsonArray("1"),["simulated"]=true};
    /// <summary>Create simulated evidence for the specific ID.</summary>
    public JsonObject Issue(string id)=>new(){["proof"]=Mpp.Encode(Mpp.Mac(id,secret))};
    /// <inheritdoc/>
    public ValueTask<string> VerifyAsync(JsonObject challenge,JsonObject payload,CancellationToken token)
    {
        var id=Mpp.S(challenge["id"]);
        if(id.Length<16||!Mpp.Same(Mpp.S(payload["proof"]),Mpp.S(Issue(id)["proof"])))throw new MppException("verification_failed");
        return ValueTask.FromResult("mpp_sbx_"+id[..16]);
    }
}

/// <summary>One-time payment method selection, verification and durable fulfillment.</summary>
public sealed partial class Mpp
{
    /// <summary>HTTP snapshot.</summary>
    public const string Draft="draft-httpauth-payment-01";
    /// <summary>MCP binding snapshot.</summary>
    public const string McpBinding="draft-payment-transport-mcp-00";
    internal const string Header="Payment-Authorization";
    private static readonly string[] Fields=["realm","id","method","intent","request","expires","digest","description","opaque","header"];
    private static readonly Regex Scheme=new(@"^Payment\s+",RegexOptions.IgnoreCase|RegexOptions.CultureInvariant|RegexOptions.NonBacktracking);
    private static readonly Regex Parameter=new(@"\G([A-Za-z0-9_-]+)\s*=\s*""((?:[^""\\]|\\.)*)""\s*",RegexOptions.CultureInvariant,TimeSpan.FromMilliseconds(250));
    private readonly IStateStore store;
    private readonly string key,realm,defaultMethod,intent;
    private readonly Dictionary<string,IMppMethod> methods=new(StringComparer.Ordinal);
    private readonly TimeSpan lifetime;
    private TimeSpan Retention=>lifetime+TimeSpan.FromSeconds(60);
    /// <summary>Duration of a fulfillment claim between renewals.</summary>
    public TimeSpan Lease{get;}
    /// <summary>For application timestamps. Storage retries use a monotonic clock.</summary>
    public TimeProvider Clock{get;init;}=TimeProvider.System;
    private long Now=>Clock.GetUtcNow().ToUnixTimeMilliseconds();

    /// <summary>Use a shared atomic store and the same host-owned challenge key on all workers.</summary>
    public Mpp(IStateStore store,string realm,string challengeKey,IEnumerable<IMppMethod> methods,string defaultMethod,
               string intent="charge",TimeSpan? ttl=null,TimeSpan? lease=null)
    {
        this.store=store;
        this.realm=realm;
        key=challengeKey;
        this.intent=intent;
        this.defaultMethod=defaultMethod;
        lifetime=ttl??TimeSpan.FromMinutes(5);
        Lease=lease??TimeSpan.FromSeconds(30);
        if(realm.Length==0||Invalid(realm)||key.Length==0||lifetime<=TimeSpan.Zero||Lease<=TimeSpan.Zero)
            throw new ArgumentException("Expected a realm, key, positive lifetime and lease");
        foreach(var method in methods)this.methods.TryAdd(S(method.Capabilities()["name"]),method);
        _=Method(defaultMethod);
    }
    /// <summary>Select a configured processor, or refuse the unknown name.</summary>
    public IMppMethod Method(string name)=>methods.TryGetValue(name,out var method)?method:throw new MppException("unsupported_method");
    internal static string S(JsonNode? v)=>v is JsonValue j&&j.TryGetValue<string>(out var s)?s:"";
    private static bool Invalid(string s)=>s.Any(c=>c<32||c==127);
    private static void Check(bool ok,string code="malformed"){if(!ok)throw new MppException(code);}
    private static string Stamp(DateTimeOffset d)=>d.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'",CultureInfo.InvariantCulture);
    internal static string Encode(byte[] bytes)=>WebEncoders.Base64UrlEncode(bytes);
    internal static byte[] Mac(string s,string key)=>HMACSHA256.HashData(Encoding.UTF8.GetBytes(key),Encoding.UTF8.GetBytes(s));
    internal static string Digest(string s)=>Encode(SHA256.HashData(Encoding.UTF8.GetBytes(s)));
    internal static bool Same(string a,string b)=>CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(a),Encoding.UTF8.GetBytes(b));
    private static string EncodeObject(JsonObject v)=>Encode(Encoding.UTF8.GetBytes(Arguments.StableStringify(v)));

    /// <summary>Quote a challenge for a WWW-Authenticate response header.</summary>
    public static string SerializeChallenge(JsonObject c)
    {
        Check(Fields.Take(5).All(k=>S(c[k]).Length>0)&&(!c.ContainsKey("header")||S(c["header"])==Header));
        Check(c.All(e=>e.Value is JsonValue v&&v.TryGetValue<string>(out var s)&&!Invalid(s)));
        return "Payment "+string.Join(", ",Fields.Where(k=>S(c[k]).Length>0)
            .Select(k=>k+"=\""+S(c[k]).Replace("\\","\\\\").Replace("\"","\\\"")+"\""));
    }

    /// <summary>Parse quoted parameters without accepting duplicates or unparsed text.</summary>
    public static JsonObject ParseChallenge(string raw)
    {
        Check(raw.Length<=65536&&!Invalid(raw.Replace("\t","")));
        var s=raw.Trim();
        var start=Scheme.Match(s);Check(start.Success);
        int i=start.Length;
        var fields=new JsonObject();
        while(true)
        {
            var match=Parameter.Match(s,i);Check(match.Success);
            var k=match.Groups[1].Value.ToLowerInvariant();
            Check(!fields.ContainsKey(k));
            fields[k]=Regex.Replace(match.Groups[2].Value,@"\\(.)","$1");
            i+=match.Length;
            if(i==s.Length)break;
            Check(s[i++]==',');
            while(i<s.Length&&char.IsWhiteSpace(s[i]))i++;
        }
        _=SerializeChallenge(fields);
        var result=new JsonObject();
        foreach(var k in Fields)if(S(fields[k]).Length!=0)result[k]=S(fields[k]);
        return result;
    }
    /// <summary>Encode a payment credential for a sensitive request header.</summary>
    public static string EncodeCredential(JsonObject credential)=>EncodeObject(credential);
    /// <summary>Encode the method receipt.</summary>
    public static string EncodeReceipt(JsonObject receipt)=>EncodeObject(receipt);
    /// <summary>Decode a bounded, strict JSON credential. Verification is a separate step.</summary>
    public static JsonObject DecodeCredential(string raw)
    {
        try
        {
            Check(raw.Length<=1048576);
            var text=Scheme.Replace(raw,"",1).Trim();
            byte[] buf=WebEncoders.Base64UrlDecode(text);
            Check(Encode(buf)==text);
            var item=JsonNode.Parse(buf,null,new(){AllowDuplicateProperties=false,MaxDepth=48})!.AsObject();
            if(item["challenge"] is JsonObject challenge)item["challenge"]=SerializeChallenge(challenge);
            Check(item["challenge"] is JsonValue j&&j.TryGetValue<string>(out _)&&item["payload"] is JsonObject);
            return item;
        }
        catch(Exception e)when(e is not OperationCanceledException){throw new MppException("malformed");}
    }

    private string Id(JsonObject c)
    {
        var parts=new List<string>{"mpp1"};
        foreach(string k in new[]{"realm","method","intent","request","expires","digest","opaque","header"})
        {
            if(k=="header"&&c[k] is null)continue;
            string value=S(c[k]);Check(!Invalid(value)&&!value.Contains('|'));parts.Add(value);
        }
        return Convert.ToHexStringLower(Mac(string.Join('|',parts),key).AsSpan(0,16));
    }
    /// <summary>Issue a short-lived, request-specific challenge. A fresh nonce is the default opaque value.</summary>
    public JsonObject Issue(JsonObject request,string? method=null,string? description=null,string? opaque=null,string? header=null)
    {
        method??=defaultMethod;
        _=Method(method);
        string raw=Arguments.StableStringify(request);
        var c=new JsonObject{["realm"]=realm,["method"]=method,["intent"]=intent,
            ["expires"]=Stamp(Clock.GetUtcNow()+lifetime),["digest"]="sha-256="+Digest(raw),
            ["request"]=Encode(Encoding.UTF8.GetBytes(raw))};
        opaque??=EncodeObject(new JsonObject{["nonce"]=Guid.NewGuid().ToString()});
        if(opaque.Length>0)c["opaque"]=opaque;
        if(header!=null)c["header"]=header;
        if(description!=null)c["description"]=description;
        c["id"]=Id(c);
        _=SerializeChallenge(c);
        return c;
    }
    internal JsonObject Bind(JsonObject request,JsonObject price,Principal principal)
    {
        JsonObject result=request.DeepClone().AsObject();
        result.Remove("agAccount");result["amount"]=price.DeepClone();
        if(!principal.Anonymous)result["agAccount"]=Encode(Mac(Arguments.StableStringify(new JsonArray("subject",principal.Tenant??"",principal.Id)),key));
        return result;
    }

    /// <summary>Verify exact terms, the challenge lifetime, optional method and transport. Only one worker verifies payment.</summary>
    public async ValueTask<JsonObject> VerifyAsync(string credential,JsonObject request,string? method=null,
          string? transport=null,CancellationToken token=default)
    {
        var proof=DecodeCredential(credential);
        JsonObject c;
        try{c=ParseChallenge(S(proof["challenge"]));}
        catch(ArgumentException){throw new MppException("invalid_challenge");}
        Check(transport is null||transport==((string?)c["header"]??"Authorization"),"invalid_challenge");
        var id=S(c["id"]);
        Check(method is null||S(c["method"])==method,"method_mismatch");
        Check(Same(id,Id(c))&&S(c["realm"])==realm&&S(c["intent"])==intent,"invalid_challenge");
        Check(S(c["request"])==EncodeObject(request),"request_mismatch");
        Check(DateTimeOffset.TryParse(S(c["expires"]),CultureInfo.InvariantCulture,DateTimeStyles.RoundtripKind,out var exp)&&exp.ToUnixTimeMilliseconds()>=Now,"expired");
        var verifier=Method(S(c["method"]));
        var payload=proof["payload"]!.AsObject();
        string hash=Digest(Arguments.StableStringify(payload)),used="mpp:used:"+id;
        if(!await store.AddAsync(used,hash,Retention,token))
        {
            var seen=await store.GetAsync(used,token);
            if(seen is JsonValue v&&v.TryGetValue<string>(out string? saved))Check(Same(saved,hash),"verification_failed");
            return await RecoverAsync(c,hash,token);
        }
        if(await OutcomeAsync(id,token)!=null||await store.GetAsync("mpp:accepted:"+id,token)!=null)return await RecoverAsync(c,hash,token);
        await store.SetAsync("mpp:payload:"+id,hash,Retention,token);
        string reference;
        try{reference=await verifier.VerifyAsync(c.DeepClone().AsObject(),payload,token);}
        catch(Exception e)when(e is not OperationCanceledException)
        {
            await store.DeleteAsync(used,token);
            throw new MppException("verification_failed");
        }
        var r=new JsonObject{["status"]="success",["method"]=S(c["method"]),["timestamp"]=Stamp(Clock.GetUtcNow()),["reference"]=reference};
        await store.SetAsync("mpp:accepted:"+id,r,Retention,token);
        return await BeginAsync(c,r,token)??await RecoverAsync(c,hash,token);
    }
}

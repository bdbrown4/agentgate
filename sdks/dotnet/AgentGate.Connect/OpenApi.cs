using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Source identity available to operation filters, naming and access callbacks.</summary>
public sealed record OpenApiOperation(string Method, string Path, string? OperationId);

/// <summary>Host policy for a reviewed document. An injected transport must disable redirects and ambient cookies.</summary>
public sealed record OpenApiOptions(
    string? BaseUrl = null,
    Func<OpenApiOperation, bool>? Filter = null,
    Func<OpenApiOperation, string>? Name = null,
    Func<OpenApiOperation, bool>? Public = null,
    Func<OpenApiOperation, string[]>? Scopes = null,
    Func<OpenApiOperation, bool>? RequireApproval = null,
    Func<OpenApiOperation, IReadOnlyDictionary<string, string>>? Headers = null,
    bool IncludeSensitiveHeaders = false,
    Func<CancellationToken, ValueTask<string>>? UpstreamAuth = null,
    string AuthHeader = "authorization",
    HttpMessageInvoker? Transport = null);

/// <summary>Translate OpenAPI 3 operations into native MCP tool declarations without issuing requests.</summary>
public static class OpenApi
{
    private static readonly HttpMessageInvoker Client = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false, UseCookies = false, UseProxy = false, PooledConnectionLifetime = TimeSpan.FromMinutes(5)
    });
    private static readonly string[] Methods = ["get", "post", "put", "patch", "delete"];
    private sealed record Route(string Path, JsonObject Item, string[] Segments);
    private static string? Text(JsonNode? v) => v is JsonValue j && j.TryGetValue<string>(out var s) ? s : null;
    private static IEnumerable<JsonNode?> List(JsonNode? value) => value as JsonArray ?? [];

    private static JsonNode? Inline(JsonNode? input, JsonObject document)
    {
        int left = 100_000;
        HashSet<string> seen = [];
        JsonNode? Visit(JsonNode? value, int depth)
        {
            if (depth > 64 || --left < 0) throw new ArgumentException("OpenAPI reference expansion exceeds the import limit");
            if (value is JsonArray list) return new JsonArray(list.Select(x => Visit(x,depth+1)).ToArray());
            if (value is not JsonObject obj) return value?.DeepClone();
            if (Text(obj["$ref"]) is string pointer && pointer.StartsWith("#/", StringComparison.Ordinal))
            {
                if (!seen.Add(pointer)) return new JsonObject();
                try
                {
                    JsonNode? target = document;
                    foreach (var key in pointer[2..].Split('/').Select(k => k.Replace("~1","/").Replace("~0","~")))
                    {
                        if (target is JsonObject map && map.TryGetPropertyValue(key, out var child)) target = child;
                        else if (target is JsonArray a && int.TryParse(key, out int i) && i >= 0 && i < a.Count) target = a[i];
                        else return obj.DeepClone();
                    }
                    if (target is not JsonObject source) throw new ArgumentException("Unsupported parameter reference.");
                    var merged = source.DeepClone().AsObject();
                    foreach (var (key, v) in obj)
                        if (key != "$ref") merged[key] = v?.DeepClone();
                    return Visit(merged, depth+1);
                }
                finally { seen.Remove(pointer); }
            }
            var result = new JsonObject();
            foreach (var (k,v) in obj) result[k] = Visit(v,depth+1);
            return result;
        }
        return Visit(input,0);
    }

    // Only visit schema positions. Examples, enum values and default objects are data.
    private static void Normalize(JsonNode? value, bool legacy)
    {
        if (value is not JsonObject schema) return;
        foreach (var key in new[] { "title", "description" })
        {
            if (Text(schema[key]) is string s) schema[key] = AgentGateway.CleanMetadata(s, key=="title" ? 256 : 2048);
            else schema.Remove(key);
        }
        if (legacy)
        {
            if (schema["nullable"]?.GetValueKind() == JsonValueKind.True && Text(schema["type"]) is string t && t!="null")
                schema["type"] = new JsonArray(t,"null");
            schema.Remove("nullable");
            foreach (var (edge, exclusive) in new[] { ("minimum","exclusiveMinimum"), ("maximum","exclusiveMaximum") })
            {
                if (schema[exclusive]?.GetValueKind() == JsonValueKind.False) schema.Remove(exclusive);
                else if (schema[exclusive]?.GetValueKind() == JsonValueKind.True)
                {
                    if (schema[edge]?.GetValueKind() != JsonValueKind.Number) throw new ArgumentException("Exclusive bounds require a numeric limit.");
                    schema[exclusive] = schema[edge]!.DeepClone();
                    schema.Remove(edge);
                }
            }
        }
        if (schema["properties"] is JsonObject props)
            foreach (var property in props) Normalize(property.Value, legacy);
        foreach (var key in new[] { "items", "additionalProperties", "not" }) Normalize(schema[key], legacy);
        foreach (var key in new[] { "allOf", "anyOf", "oneOf" })
            foreach (var item in List(schema[key])) Normalize(item, legacy);
    }

    private static bool Kind(JsonNode? value, string kind) => value is JsonObject s &&
        (Text(s["type"]) == kind || List(s["type"]).Any(n => Text(n) == kind));

    private static void Check(JsonObject p)
    {
        var query = Text(p["in"]) == "query";
        var schema = p["schema"] as JsonObject;
        var items = schema?["items"];
        if (p.ContainsKey("content") || p.ContainsKey("style") && Text(p["style"]) != (query ? "form" : "simple") ||
            p.ContainsKey("explode") && p["explode"]?.GetValueKind() is not (JsonValueKind.False or JsonValueKind.True) ||
            p.ContainsKey("allowReserved") && p["allowReserved"]?.GetValueKind()!=JsonValueKind.False ||
            Kind(schema,"object") || Kind(schema,"array") && (!query || p["explode"]?.GetValueKind()==JsonValueKind.False ||
                Kind(items,"object") || Kind(items,"array")))
            throw new ArgumentException("Use scalar parameters or exploded form query arrays.");
    }

    private static JsonObject[] Parameters(JsonObject doc, JsonObject item, JsonObject op, bool sensitive)
    {
        Dictionary<(string?,string), JsonObject> parameters = [];
        foreach (var raw in List(item["parameters"]).Concat(List(op["parameters"])))
        {
            if (Inline(raw,doc) is not JsonObject p || Text(p["name"]) is not string name) continue;
            var loc = Text(p["in"]);
            if (loc == "header") name = name.ToLowerInvariant();
            if (loc == "cookie" || loc == "header" && !sensitive && name is "authorization" or "cookie" or "proxy-authorization" or "set-cookie") continue;
            parameters[(loc,name)] = p;
        }
        return parameters.Values.ToArray();
    }

    private static (JsonObject Input, bool Body) Schema(JsonObject doc, JsonObject op, JsonObject[] parameters, bool legacy)
    {
        JsonArray required = [];
        var props = new JsonObject();
        foreach (var p in parameters)
        {
            Check(p);
            var name = (string)p["name"]!;
            var part = p["schema"]?.DeepClone().AsObject() ?? new JsonObject { ["type"]="string" };
            if (Text(p["description"]) is { Length: > 0 } desc) part["description"] = desc;
            props[name] = part;
            if (Text(p["in"])=="path" || (bool?)p["required"]==true) required.Add(name);
        }
        var body = Inline(op["requestBody"],doc);
        var media = body?["content"] as JsonObject;
        bool accepts = media is { Count: > 0 };
        if (accepts)
        {
            var part = media!["application/json"] ?? media!.First().Value;
            props["body"] = part?["schema"]?.DeepClone() ?? new JsonObject { ["type"]="object" };
            if ((bool?)body!["required"]==true) required.Add("body");
        }
        var result = new JsonObject { ["type"]="object", ["properties"]=props };
        if (required.Count!=0) result["required"]=required;
        Normalize(result,legacy);
        return (result,accepts);
    }

    private static string[] Parts(string path)
    {
        if (Regex.IsMatch(path, "%(?![A-Fa-f0-9]{2})")) throw new ArgumentException("Invalid path encoding.");
        return path.Split('/', StringSplitOptions.RemoveEmptyEntries).Select(s => Uri.UnescapeDataString(s).ToLowerInvariant()).ToArray();
    }
    private static bool Fits(string pat, string part)
    {
        var start = pat.IndexOf('{');
        if (start < 0) return pat == part;
        return part.StartsWith(pat[..start], StringComparison.Ordinal) &&
               part.EndsWith(pat[(pat.LastIndexOf('}')+1)..], StringComparison.Ordinal);
    }
    private static string Scalar(JsonNode? v) => v?.GetValueKind() switch
    {
        JsonValueKind.String => (string)v!,
        JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False => Arguments.StableStringify(v),
        _ => throw new ArgumentException("Unsupported parameter value.")
    };
    private static string Form(string s) => Uri.EscapeDataString(s).Replace("%20","+").Replace("~","%7E").Replace("%2A","*");
    private static string Segment(string s) => Uri.EscapeDataString(s).Replace("%21","!").Replace("%27","'").Replace("%28","(")
        .Replace("%29",")").Replace("%2A","*");

    private static string Resolve(OpenApiOperation source, Route[] routes, JsonObject[] parameters, JsonObject args,
        Dictionary<string,string> headers)
    {
        var path = source.Path;
        List<string> query = [];
        foreach (var p in parameters)
        {
            var (loc,key) = (Text(p["in"]), (string)p["name"]!);
            if (args[key] is not JsonNode v) continue;
            if (loc == "query" && v is JsonArray entries && (bool?)p["explode"] != false)
            {
                foreach (var entry in entries) query.Add(Form(key)+"="+Form(Scalar(entry)));
                continue;
            }
            var s = Scalar(v);
            if (loc=="query") query.Add(Form(key)+"="+Form(s));
            if (loc=="header") headers[key]=s;
            if (loc=="path")
            {
                if (s is "." or ".." or "" || Regex.IsMatch(s,@"[/\\\x00-\x1f\x7f]|%[A-Fa-f0-9]{2}"))
                    throw new ArgumentException("Expected a single unencoded path segment.");
                var marker = "{"+key+"}";
                var i = path.IndexOf(marker,StringComparison.Ordinal);
                if (i>=0) path = path[..i]+Segment(s)+path[(i+marker.Length)..];
            }
        }
        if (path.Contains('{')) throw new ArgumentException("Unresolved path variable.");
        var parts = Parts(path);
        foreach (var route in routes)
        {
            if (route.Path == source.Path || parts.Length!=route.Segments.Length ||
                !route.Item.ContainsKey(source.Method) && !route.Item.ContainsKey("$ref") ||
                route.Path.Contains('{') && !source.Path.Contains('{')) continue;
            if (route.Segments.Zip(parts,Fits).All(x=>x)) throw new ArgumentException("Ambiguous OpenAPI operation.");
        }
        return query.Count==0 ? path : path+"?"+string.Join('&',query);
    }

    private static GatewayHandler Dispatch(OpenApiOptions options, string root, OpenApiOperation source,
        Route[] routes, JsonObject[] parameters, bool accepts) => async (args,call) =>
    {
        var headers = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        var path = Resolve(source,routes,parameters,args,headers);
        if (!Uri.TryCreate(root,UriKind.Absolute,out var host) || host.Scheme is not ("http" or "https") ||
            host.UserInfo.Length!=0 || host.Query.Length!=0 || host.Fragment.Length!=0) throw new ArgumentException("Configure a fixed HTTP upstream.");
        using var request = new HttpRequestMessage(new HttpMethod(source.Method.ToUpperInvariant()),root+path);
        if (options.Headers != null)
            foreach (var pair in options.Headers(source)) headers[pair.Key] = pair.Value;
        if (options.UpstreamAuth!=null) headers[options.AuthHeader] = await options.UpstreamAuth(call.Cancellation);
        if (accepts && args.TryGetPropertyValue("body",out var body))
        {
            headers.TryAdd("Content-Type","application/json");
            request.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(Text(body) ?? body?.ToJsonString() ?? "null"));
        }
        foreach (var (key,v) in headers)
        {
            if (v.Contains('\r') || v.Contains('\n')) throw new ArgumentException("Invalid header.");
            if (key.StartsWith("Content-",StringComparison.OrdinalIgnoreCase)) request.Content?.Headers.Add(key,v);
            else request.Headers.Add(key,v);
        }
        using var response = await (options.Transport ?? Client).SendAsync(request,call.Cancellation);
        if ((int)response.StatusCode is >=300 and <400) throw new HttpRequestException("Unexpected redirect.");
        var text = await response.Content.ReadAsStringAsync(call.Cancellation);
        var result = new JsonObject();
        if (!response.IsSuccessStatusCode)
        {
            result["isError"]=true;
            text=$"HTTP {(int)response.StatusCode} {response.ReasonPhrase}\n\n{text}";
        }
        result["content"]=new JsonArray(new JsonObject{["type"]="text",["text"]=text});
        return result;
    };

    /// <summary>Import raw text with a host-supplied parser.</summary>
    public static IReadOnlyList<GatewayTool> Import(string text, Func<string,JsonObject> parser, OpenApiOptions options)
        => Import(parser(text), options);

    /// <summary>Import a parsed document. Apply each returned tool to AgentGateway.Tool before serving.</summary>
    public static IReadOnlyList<GatewayTool> Import(JsonObject document, OpenApiOptions options)
    {
        var version = Text(document["openapi"]) ?? "";
        bool legacy = version=="3.0" || version.StartsWith("3.0.", StringComparison.Ordinal);
        var root = (options.BaseUrl ?? Text(List(document["servers"]).FirstOrDefault()?["url"]) ?? "").TrimEnd('/');
        var routes = (document["paths"] as JsonObject ?? new JsonObject())
            .Where(x=>x.Key.StartsWith('/') && x.Value is JsonObject)
            .Select(x=>new Route(x.Key,x.Value!.AsObject(),Parts(x.Key))).ToArray();
        var names = new HashSet<string>();
        var tools = new List<GatewayTool>();
        foreach (var route in routes)
        foreach (var method in Methods)
        {
            if (route.Item[method] is not JsonObject op) continue;
            var source = new OpenApiOperation(method,route.Path,Text(op["operationId"]));
            if (options.Filter?.Invoke(source) == false) continue;
            var raw = options.Name?.Invoke(source) ?? source.OperationId ?? method+"_"+route.Path;
            var key = Regex.Replace(raw, @"[^A-Za-z0-9-]+","_").Trim('_');
            if (key.Length>64) key=key[..64];
            if (key=="") key="tool";
            if (!names.Add(key)) throw new ArgumentException("Duplicate imported tool name.");
            var parameters = Parameters(document,route.Item,op,options.IncludeSensitiveHeaders);
            var (input,body) = Schema(document,op,parameters,legacy);
            var desc = Text(op["summary"]) ?? Text(op["description"]) ?? method.ToUpperInvariant()+" "+route.Path;
            var scopes = options.Scopes?.Invoke(source) ?? [];
            tools.Add(new(key,AgentGateway.CleanMetadata(desc),input,Dispatch(options,root,source,routes,parameters,body),
                Public:scopes.Length==0 && options.Public?.Invoke(source)==true,Scopes:scopes,
                RequiresApproval:options.RequireApproval?.Invoke(source)==true));
        }
        return tools;
    }
}

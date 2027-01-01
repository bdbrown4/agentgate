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
    private static readonly HttpMessageInvoker Client = new(OutboundHttp.Handler());
    private static readonly string[] Methods = ["get", "post", "put", "patch", "delete"];
    private sealed record Route(string Path, JsonObject Item, string[] Segments);
    private static string? Text(JsonNode? v) => v is JsonValue j && j.TryGetValue<string>(out var s) ? s : null;
    private static IEnumerable<JsonNode?> List(JsonNode? value) => value as JsonArray ?? [];

    private static JsonNode ResolvePointer(JsonNode? reference, JsonObject document)
    {
        var raw = Text(reference) ?? "";
        if (!raw.StartsWith('#') || Regex.IsMatch(raw, "%(?![A-Fa-f0-9]{2})"))
            throw new ArgumentException("OpenAPI requires a local JSON pointer.");
        var pointer = Uri.UnescapeDataString(raw[1..]);
        if (!pointer.StartsWith('/') || Regex.IsMatch(pointer, "~(?![01])"))
            throw new ArgumentException("Invalid OpenAPI reference.");
        JsonNode? target = document;
        foreach (var segment in pointer[1..].Split('/'))
        {
            var key = segment.Replace("~1", "/").Replace("~0", "~");
            if (target is JsonObject map && map.TryGetPropertyValue(key, out var child)) target = child;
            else if (target is JsonArray list && int.TryParse(key, System.Globalization.NumberStyles.None,
                     System.Globalization.CultureInfo.InvariantCulture, out int index) && index >= 0 && index < list.Count &&
                     key == index.ToString(System.Globalization.CultureInfo.InvariantCulture))
                target = list[index];
            else throw new ArgumentException("Unresolved local OpenAPI reference: " + DisplayText.Limit(DisplayText.Visible(raw), 256));
        }
        return target ?? throw new ArgumentException("Null OpenAPI reference target.");
    }

    private static JsonObject Declaration(JsonNode? input, JsonObject document)
    {
        var current = input as JsonObject ?? throw new ArgumentException("Malformed OpenAPI declaration.");
        HashSet<JsonObject> seen = [];
        while (current.ContainsKey("$ref"))
        {
            if (!seen.Add(current) || seen.Count > 64) throw new ArgumentException("Cyclic OpenAPI declaration.");
            current = ResolvePointer(current["$ref"], document) as JsonObject ??
                throw new ArgumentException("Expected an OpenAPI object reference.");
        }
        return current;
    }

    private static JsonNode Inline(JsonNode? input, JsonObject document, bool legacy)
    {
        int left = 100_000;
        HashSet<JsonNode> seen = [];
        JsonNode Visit(JsonNode? value, int depth)
        {
            if (depth > 64 || --left < 0) throw new ArgumentException("OpenAPI reference expansion exceeds the import limit.");
            if (value?.GetValueKind() is JsonValueKind.True or JsonValueKind.False) return value.DeepClone();
            if (value is not JsonObject obj) throw new ArgumentException("Expected a schema object or boolean.");
            JsonNode? reference = null;
            if (obj.ContainsKey("$ref"))
            {
                var target = ResolvePointer(obj["$ref"], document);
                if (!seen.Add(target)) return new JsonObject();
                try { reference = Visit(target, depth + 1); }
                finally { seen.Remove(target); }
                if (legacy || obj.Count == 1) return reference;
            }
            var result = new JsonObject();
            foreach (var (k, child) in obj)
            {
                if (k == "$ref") continue;
                if (k is "properties" or "$defs" or "definitions" or "patternProperties" or "dependentSchemas"
                    && child is JsonObject map)
                {
                    var fields = new JsonObject();
                    foreach (var pair in map) fields[pair.Key] = Visit(pair.Value, depth + 1);
                    result[k] = fields;
                }
                else if (k is "allOf" or "anyOf" or "oneOf" or "prefixItems" && child is JsonArray list)
                    result[k] = new JsonArray(list.Select(x => Visit(x, depth + 1)).ToArray());
                else if (k is "items" or "additionalProperties" or "not" or "contains" or "propertyNames" or
                    "unevaluatedProperties" or "if" or "then" or "else") result[k] = Visit(child, depth + 1);
                else result[k] = child?.DeepClone();
            }
            // OpenAPI 3.1 schema siblings are constraints in addition to the
            // target. Object overlay would silently discard duplicate keys.
            return reference == null ? result : new JsonObject { ["allOf"] = new JsonArray(reference, result) };
        }
        return Visit(input, 0);
    }

    private static IEnumerable<JsonObject> Branches(JsonNode? value)
    {
        if (value is not JsonObject schema) yield break;
        yield return schema;
        foreach (var key in new[] { "allOf", "anyOf", "oneOf" })
        {
            if (!schema.TryGetPropertyValue(key, out var children)) continue;
            if (children is not JsonArray { Count: > 0 }) throw new ArgumentException("Expected a nonempty OpenAPI " + key);
            foreach (var child in List(children))
                foreach (var node in Branches(child)) yield return node;
        }
    }

    // Project readOnly fields out of the advertised request schema. A field
    // and its required entry may be on opposite sides of a 3.1 $ref.
    // Keep a detached guard for direct handler calls and custom validators.
    private static JsonObject? RequestFields(JsonNode? value)
    {
        if (value is not JsonObject schema) return null;
        var group = Branches(schema).ToArray();
        HashSet<string> blocked = new(StringComparer.Ordinal);
        foreach (var node in group)
        {
            if (AgentGateway.Bool(node["readOnly"])) return new JsonObject { ["allOf"] = new JsonArray(false) };
            if (!node.TryGetPropertyValue("properties", out var props)) continue;
            if (props is not JsonObject fields) throw new ArgumentException("Invalid OpenAPI properties.");
            foreach (var pair in fields)
                if (Branches(pair.Value).Any(part => AgentGateway.Bool(part["readOnly"]))) blocked.Add(pair.Key);
        }

        List<JsonObject> checks = [];
        foreach (var node in group)
        {
            var check = new JsonObject();
            var nested = new JsonObject();
            if (node["properties"] is JsonObject fields)
            {
                foreach (var pair in fields.ToArray())
                {
                    if (blocked.Contains(pair.Key)) fields.Remove(pair.Key);
                    else if (RequestFields(pair.Value) is { } child) nested[pair.Key] = child;
                }
            }
            if (blocked.Count > 0 && node["required"] is JsonArray required)
            {
                for (int i = required.Count - 1; i >= 0; i--)
                    if (Text(required[i]) is { } name && blocked.Contains(name)) required.RemoveAt(i);
                if (required.Count == 0) node.Remove("required");
            }
            foreach (var key in new[] { "items", "additionalProperties" })
                if (RequestFields(node[key]) is { } child) check[key] = child;
            if (check.ContainsKey("additionalProperties") && node["properties"] is JsonObject props)
                foreach (var pair in props) nested[pair.Key] ??= true;
            if (nested.Count > 0) check["properties"] = nested;
            if (check.Count > 0) checks.Add(check);
        }
        if (blocked.Count > 0)
        {
            var denied = new JsonObject();
            foreach (var name in blocked) denied[name] = false;
            var guard = new JsonObject { ["properties"] = denied };
            if (schema["additionalProperties"]?.GetValueKind() != JsonValueKind.False)
            {
                schema["allOf"] ??= new JsonArray();
                schema["allOf"]!.AsArray().Add(guard.DeepClone());
            }
            checks.Add(guard);
        }
        return checks.Count switch
        {
            0 => null,
            1 => checks[0],
            _ => new JsonObject { ["allOf"] = new JsonArray(checks.ToArray()) },
        };
    }

    // Only visit schema positions. Examples, enum values and default objects are data.
    private static void Normalize(JsonNode? value, bool legacy)
    {
        if (value is not JsonObject schema) return;
        foreach (var key in new[] { "title", "description" })
        {
            if (Text(schema[key]) is string s) schema[key] = AgentGateway.CleanMetadata(s, key == "title" ? 256 : 2048);
            else schema.Remove(key);
        }
        if (legacy)
        {
            if (schema["nullable"]?.GetValueKind() == JsonValueKind.True && Text(schema["type"]) is string t && t != "null")
                schema["type"] = new JsonArray(t, "null");
            schema.Remove("nullable");
            foreach (var (edge, exclusive) in new[] { ("minimum", "exclusiveMinimum"), ("maximum", "exclusiveMaximum") })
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
        var incompatible = Branches(p["schema"]).Any(schema =>
            Kind(schema, "object") || Kind(schema, "array") &&
                (!query || p["explode"]?.GetValueKind() == JsonValueKind.False ||
                 Branches(schema["items"]).Any(item => Kind(item, "object") || Kind(item, "array"))));
        if (p.ContainsKey("content") || p.ContainsKey("style") && Text(p["style"]) != (query ? "form" : "simple") ||
            p.ContainsKey("explode") && p["explode"]?.GetValueKind() is not (JsonValueKind.False or JsonValueKind.True) ||
            p.ContainsKey("allowReserved") && p["allowReserved"]?.GetValueKind() != JsonValueKind.False ||
            incompatible)
            throw new ArgumentException("Use scalar parameters or exploded form query arrays.");
    }

    private static JsonObject[] Parameters(JsonObject doc, JsonObject item, JsonObject op, bool sensitive, bool legacy)
    {
        Dictionary<(string?, string), JsonObject> parameters = [];
        if (item.ContainsKey("parameters") && item["parameters"] is not JsonArray ||
            op.ContainsKey("parameters") && op["parameters"] is not JsonArray)
            throw new ArgumentException("Expected an array of parameters.");
        foreach (var raw in List(item["parameters"]).Concat(List(op["parameters"])))
        {
            var p = Declaration(raw, doc).DeepClone().AsObject();
            if (Text(p["name"]) is not { Length: > 0 } name) throw new ArgumentException("Missing OpenAPI parameter name.");
            var loc = Text(p["in"]);
            if (loc is not ("path" or "query" or "header" or "cookie"))
                throw new ArgumentException("Unsupported OpenAPI parameter location.");
            if (loc == "header")
            {
                if (!OutboundHttp.HeaderName(name)) throw new ArgumentException("Invalid OpenAPI header name.");
                name = name.ToLowerInvariant();
                if (name is "host" or "content-length" or "transfer-encoding" or "connection" or "content-type"
                    or "content-encoding" or "upgrade" or "trailer" or "te") continue;
            }
            if (loc == "cookie" || loc == "header" && !sensitive && name is "authorization" or "cookie" or "proxy-authorization" or "set-cookie") continue;
            if (p.ContainsKey("schema")) p["schema"] = Inline(p["schema"], doc, legacy);
            parameters[(loc, name)] = p;
        }
        return parameters.Values.ToArray();
    }

    private static (JsonObject Input, string? MediaType, JsonObject? Guard) Schema(JsonObject doc, JsonObject op, JsonObject[] parameters, bool legacy)
    {
        JsonArray required = [];
        var props = new JsonObject();
        foreach (var p in parameters)
        {
            Check(p);
            var name = (string)p["name"]!;
            if (props.ContainsKey(name)) throw new ArgumentException("Ambiguous OpenAPI parameter name.");
            var part = p["schema"]?.DeepClone() ?? new JsonObject { ["type"] = "string" };
            if (part is JsonObject && Text(p["description"]) is { Length: > 0 } desc) part["description"] = desc;
            props[name] = part;
            if (Text(p["in"]) == "path" || (bool?)p["required"] == true) required.Add(name);
        }
        string? selected = null;
        JsonObject? guard = null;
        if (op.ContainsKey("requestBody"))
        {
            if (props.ContainsKey("body")) throw new ArgumentException("Reserved OpenAPI body parameter.");
            var body = Declaration(op["requestBody"], doc);
            var media = body["content"] as JsonObject ?? throw new ArgumentException("Missing request body content.");
            foreach (var key in media.Select(pair => pair.Key))
            {
                if (!System.Net.Http.Headers.MediaTypeHeaderValue.TryParse(key, out var field) ||
                    field.MediaType is not { } type || type.Contains('*') ||
                    field.CharSet?.Trim('"').ToLowerInvariant() is not (null or "utf-8" or "utf8")) continue;
                if (type.Equals("application/json", StringComparison.OrdinalIgnoreCase)) { selected = key; break; }
                if (type.EndsWith("+json", StringComparison.OrdinalIgnoreCase) &&
                    type.Length - type.IndexOf('/') - 1 > 5) selected ??= key;
            }
            if (selected == null || media[selected] is not JsonObject part)
                throw new ArgumentException("Only JSON and +json OpenAPI request bodies are supported.");
            var schema = part.ContainsKey("schema") ? Inline(part["schema"], doc, legacy) : new JsonObject { ["type"] = "object" };
            guard = RequestFields(schema);
            props["body"] = schema;
            if ((bool?)body["required"] == true) required.Add("body");
        }
        var result = new JsonObject { ["type"] = "object", ["properties"] = props };
        if (required.Count != 0) result["required"] = required;
        Normalize(result, legacy);
        return (result, selected, guard);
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
               part.EndsWith(pat[(pat.LastIndexOf('}') + 1)..], StringComparison.Ordinal);
    }
    private static string Scalar(JsonNode? v) => v?.GetValueKind() switch
    {
        JsonValueKind.String => (string)v!,
        JsonValueKind.Number => v.ToJsonString(),
        JsonValueKind.True or JsonValueKind.False => Arguments.StableStringify(v),
        _ => throw new ArgumentException("Unsupported parameter value.")
    };
    private static string Form(string s) => Uri.EscapeDataString(s).Replace("%20", "+").Replace("~", "%7E").Replace("%2A", "*");
    private static string Segment(string s) => Uri.EscapeDataString(s).Replace("%21", "!").Replace("%27", "'").Replace("%28", "(")
        .Replace("%29", ")").Replace("%2A", "*");

    private static string Resolve(OpenApiOperation source, Route[] routes, JsonObject[] parameters, JsonObject args,
        Dictionary<string, string> headers)
    {
        var path = source.Path;
        List<string> query = [];
        foreach (var p in parameters)
        {
            var (loc, key) = (Text(p["in"]), (string)p["name"]!);
            if (args[key] is not JsonNode v) continue;
            if (loc == "query" && v is JsonArray entries && (bool?)p["explode"] != false)
            {
                foreach (var entry in entries) query.Add(Form(key) + "=" + Form(Scalar(entry)));
                continue;
            }
            var s = Scalar(v);
            if (loc == "query") query.Add(Form(key) + "=" + Form(s));
            if (loc == "header") headers[key] = s;
            if (loc == "path")
            {
                if (s is "." or ".." or "" || Regex.IsMatch(s, @"[/\\\x00-\x1f\x7f]|%[A-Fa-f0-9]{2}"))
                    throw new ArgumentException("Expected a single unencoded path segment.");
                var marker = "{" + key + "}";
                var i = path.IndexOf(marker, StringComparison.Ordinal);
                if (i >= 0) path = path[..i] + Segment(s) + path[(i + marker.Length)..];
            }
        }
        if (path.Contains('{')) throw new ArgumentException("Unresolved path variable.");
        var parts = Parts(path);
        foreach (var route in routes)
        {
            if (route.Path == source.Path || parts.Length != route.Segments.Length ||
                !route.Item.ContainsKey(source.Method) && !route.Item.ContainsKey("$ref") ||
                route.Path.Contains('{') && !source.Path.Contains('{')) continue;
            if (route.Segments.Zip(parts, Fits).All(x => x)) throw new ArgumentException("Ambiguous OpenAPI operation.");
        }
        return query.Count == 0 ? path : path + "?" + string.Join('&', query);
    }

    private static GatewayHandler Dispatch(OpenApiOptions options, string root, OpenApiOperation source,
        Route[] routes, JsonObject[] parameters, string? mediaType, JsonObject? guard) => async (args, call) =>
    {
        if (guard != null && args.TryGetPropertyValue("body", out var payload) && GatewaySchema.Validate(guard, payload) != null)
            throw new ArgumentException("OpenAPI request contains a read-only property.");
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var path = Resolve(source, routes, parameters, args, headers);
        if (!Uri.TryCreate(root, UriKind.Absolute, out var host) || host.Scheme is not ("http" or "https") ||
            host.UserInfo.Length != 0 || host.Query.Length != 0 || host.Fragment.Length != 0) throw new ArgumentException("Configure a fixed HTTP upstream.");
        using var request = new HttpRequestMessage(new HttpMethod(source.Method.ToUpperInvariant()), root + path);
        if (options.Headers != null)
            foreach (var pair in options.Headers(source)) headers[pair.Key] = pair.Value;
        if (options.UpstreamAuth != null) headers[options.AuthHeader] = await options.UpstreamAuth(call.Cancellation);
        if (mediaType != null && args.TryGetPropertyValue("body", out var body))
        {
            headers.TryAdd("Content-Type", mediaType);
            request.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(body?.ToJsonString() ?? "null"));
        }
        foreach (var (key, value) in headers) OutboundHttp.AddHeader(request, key, value);
        OutboundHttp.Prepare(request);
        using var response = await (options.Transport ?? Client).SendAsync(request, call.Cancellation);
        if ((int)response.StatusCode is >= 300 and < 400) throw new HttpRequestException("Unexpected redirect.");
        await response.Content.LoadIntoBufferAsync(4 << 20, call.Cancellation);
        var bytes = await response.Content.ReadAsByteArrayAsync(call.Cancellation);
        var text = OutboundHttp.Decode(OutboundHttp.TextEncoding(response), bytes);
        var result = new JsonObject();
        if (!response.IsSuccessStatusCode)
        {
            result["isError"] = true;
            text = $"HTTP {(int)response.StatusCode} {response.ReasonPhrase}\n\n{text}";
        }
        result["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = text });
        return result;
    };

    /// <summary>Import raw text with a host-supplied parser.</summary>
    public static IReadOnlyList<GatewayTool> Import(string text, Func<string, JsonObject> parser, OpenApiOptions options)
        => Import(parser(text), options);

    /// <summary>Import a parsed document. Apply each returned tool to AgentGateway.Tool before serving.</summary>
    public static IReadOnlyList<GatewayTool> Import(JsonObject document, OpenApiOptions options)
    {
        if (document.ContainsKey("swagger")) throw new ArgumentException("Swagger 2.0 is not supported. Use OpenAPI 3.");
        var version = Text(document["openapi"]) ?? "";
        bool legacy = version == "3.0" || version.StartsWith("3.0.", StringComparison.Ordinal);
        var root = (options.BaseUrl ?? Text(List(document["servers"]).FirstOrDefault()?["url"]) ?? "").TrimEnd('/');
        var routes = (document["paths"] as JsonObject ?? new JsonObject())
            .Where(x => x.Key.StartsWith('/') && x.Value is JsonObject)
            .Select(x => new Route(x.Key, x.Value!.AsObject(), Parts(x.Key))).ToArray();
        var names = new HashSet<string>();
        var tools = new List<GatewayTool>();
        foreach (var route in routes)
            foreach (var method in Methods)
            {
                if (route.Item[method] is not JsonObject op) continue;
                var source = new OpenApiOperation(method, route.Path, Text(op["operationId"]));
                if (options.Filter?.Invoke(source) == false) continue;
                var raw = options.Name?.Invoke(source) ?? source.OperationId ?? method + "_" + route.Path;
                var key = Regex.Replace(raw, @"[^A-Za-z0-9-]+", "_").Trim('_');
                if (key.Length > 64) key = key[..64];
                if (key == "") key = "tool";
                if (!names.Add(key)) throw new ArgumentException("Duplicate imported tool name.");
                var parameters = Parameters(document, route.Item, op, options.IncludeSensitiveHeaders, legacy);
                var (input, body, guard) = Schema(document, op, parameters, legacy);
                var desc = Text(op["summary"]) ?? Text(op["description"]) ?? method.ToUpperInvariant() + " " + route.Path;
                var scopes = options.Scopes?.Invoke(source) ?? [];
                tools.Add(new(key, AgentGateway.CleanMetadata(desc), input, Dispatch(options, root, source, routes, parameters, body, guard),
                    Public: scopes.Length == 0 && options.Public?.Invoke(source) == true, Scopes: scopes,
                    RequiresApproval: options.RequireApproval?.Invoke(source) == true));
            }
        return tools;
    }
}

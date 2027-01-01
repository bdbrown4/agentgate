using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

public sealed partial class ConnectPlan
{
    private sealed class ApiTransport(Source source, string method, bool accepts) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage message, CancellationToken token)
        {
            var url = message.RequestUri;
            Require(url != null && url.AbsoluteUri.StartsWith(source.Url.AbsoluteUri.TrimEnd('/') + "/", StringComparison.Ordinal)
                && Regex.IsMatch(url.AbsolutePath, @"\A[a-zA-Z0-9._~/-]+\z") && method == message.Method.Method);
            using var request = new HttpRequestMessage(message.Method, url);
            request.Headers.Accept.ParseAdd("application/json");
            if (message.Content != null && await message.Content.ReadAsByteArrayAsync(token) is { Length: > 0 } bytes)
            {
                Require(accepts);
                Parse(bytes);
                request.Content = new ByteArrayContent(bytes);
                request.Content.Headers.ContentType = new("application/json");
            }
            OutboundHttp.Prepare(request);
            using var response = await source.Send(request, token);
            var media = OutboundHttp.MediaType(response);
            Require(response.IsSuccessStatusCode && (media == "application/json" || media.EndsWith("+json", StringComparison.Ordinal))
                && response.Content.Headers.ContentLength is null or <= Limit);
            using var stream = await response.Content.ReadAsStreamAsync(token);
            using var buffer = new MemoryStream();
            var chunk = new byte[16384];
            while (true)
            {
                int count = await stream.ReadAsync(chunk, token);
                if (count == 0) break;
                Require(buffer.Length + count <= Limit);
                buffer.Write(chunk, 0, count);
            }
            var parsed = Parse(buffer.GetBuffer().AsSpan(0, (int)buffer.Length));
            return new HttpResponseMessage { Content = new StringContent(parsed.ToJsonString(), Encoding.UTF8, "application/json") };
        }
    }

    // Standalone accepts only selected GET and POST operations. The general SDK
    // importer is more flexible when the application supplies its own transport.
    private void Import(JsonObject document, Source source, Dictionary<string, FederatedTool> policies)
    {
        Text(document["openapi"], 128, @"3\.[01](?:\.[0-9]+)?");
        var paths = Object(document["paths"]);
        foreach (var (name, rule) in policies)
        {
            var match = paths.SelectMany(item => Object(item.Value)
                .Where(op => op.Value is JsonObject v && Str(v["operationId"]) == name)
                .Select(op => (path: item.Key, item: Object(item.Value), method: op.Key, operation: Object(op.Value)))).Single();
            Require(match.method is "get" or "post" && match.path.StartsWith('/') && !match.path.EndsWith("//", StringComparison.Ordinal));
            var segments = match.path.TrimEnd('/')[1..].Split('/');
            Require(segments.All(s => s is not ("." or "..") && Regex.IsMatch(s, @"\A(?:[A-Za-z0-9._~-]+|\{[A-Za-z0-9_]+\})\z")));
            var slots = segments.Where(s => s.StartsWith('{')).Select(s => s[1..^1]).ToArray();
            HashSet<string> names = new(StringComparer.Ordinal);
            List<string> variables = [];
            foreach (var node in Items(match.item, "parameters", true).Concat(Items(match.operation, "parameters", true)))
            {
                var p = Object(node);
                var key = Text(p["name"], Limit, @"[a-zA-Z0-9][a-zA-Z0-9._-]*");
                Require(!p.ContainsKey("$ref") && Str(p["in"]) is "path" or "query" && key != "body" && names.Add(key));
                if (Str(p["in"]) == "path") variables.Add(key);
            }
            Require(slots.Order(StringComparer.Ordinal).SequenceEqual(variables.Order(StringComparer.Ordinal)));
            bool body = match.operation.ContainsKey("requestBody");
            if (body) Require(match.method == "post" && match.operation["requestBody"]?["content"]?["application/json"] is JsonObject);
            var tool = OpenApi.Import(document, new(BaseUrl: source.Url.AbsoluteUri, Filter: x => x.OperationId == name,
                Transport: new HttpMessageInvoker(new ApiTransport(source, match.method.ToUpperInvariant(), body)))).Single();
            tool.InputSchema["type"] = "object";
            tool.InputSchema["additionalProperties"] = false;
            async ValueTask<JsonObject> Dispatch(JsonObject args, CallContext call)
            {
                try
                {
                    foreach (var key in slots)
                    {
                        var v = args[key];
                        Require(v != null && v.GetValueKind() is JsonValueKind.Number or JsonValueKind.String
                            && Regex.IsMatch(v.ToString(), @"\A[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*\z"));
                    }
                    Require(!args.ContainsKey("body") || body && args["body"] is JsonObject);
                    var result = await tool.Handler(args, call);
                    result["structuredContent"] = JsonNode.Parse((string)result["content"]![0]!["text"]!)!.AsObject();
                    return result;
                }
                catch when (!call.Cancellation.IsCancellationRequested)
                {
                    return new JsonObject
                    {
                        ["isError"] = true,
                        ["content"] = new JsonArray(new JsonObject
                        {
                            ["type"] = "text",
                            ["text"] = "The upstream API could not complete the request."
                        })
                    };
                }
            }
            operations.Add(tool with
            {
                Name = source.Name + "__" + name,
                Public = rule.Public,
                Scopes = rule.Scopes,
                TimeoutMs = source.Timeout,
                Annotations = rule.Annotations,
                Handler = Dispatch
            });
        }
    }
}

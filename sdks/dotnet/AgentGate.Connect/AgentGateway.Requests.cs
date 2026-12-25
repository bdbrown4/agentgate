using System.Diagnostics;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace AgentGate.Connect;

public sealed partial class AgentGateway
{
    // JsonNode defers decoding and duplicate-name checks. Validate the whole
    // request before any member of a batch may cause an application write.
    internal static async Task<JsonNode?> ReadJsonAsync(Stream body, CancellationToken cancellation)
    {
        static void Validate(JsonNode? node)
        {
            if (node is JsonObject record)
                foreach (var item in record) Validate(item.Value);
            else if (node is JsonArray list)
                foreach (var item in list) Validate(item);
            else if (node is JsonValue value && value.GetValueKind() == JsonValueKind.String)
                _ = value.GetValue<string>();
        }

        var root = await JsonNode.ParseAsync(body, documentOptions: new() { AllowDuplicateProperties = false },
            cancellationToken: cancellation);
        try { Validate(root); }
        catch (Exception ex) when (ex is InvalidOperationException or ArgumentException)
        {
            throw new JsonException("Invalid request JSON.", ex);
        }
        return root;
    }

    // Standalone UTF-8 JSON responses, or JSON text inside a separately encoded
    // response. Never interpolate this representation directly into HTML.
    private static readonly JsonSerializerOptions PlainJson = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };
    internal static string TextJson(JsonNode value) => value.ToJsonString(PlainJson);

    internal static ILogger? Logger(HttpContext context) =>
        context.RequestServices?.GetService<ILoggerFactory>()?.CreateLogger("AgentGate.Connect");

    internal static void LogFailure(ILogger? logger, string operation, Exception error)
    {
        if (logger != null) logger.LogError(error, "AgentGate operation {Operation} failed", operation);
        else Trace.TraceError("AgentGate operation {0} failed: {1}", operation, error);
    }

    // The host can recycle a live HttpContext as soon as its delegate returns.
    // A timed or cancelled task may still be unwinding then. Copy request data
    // before handing control to the task; it never holds the live response.
    internal static HttpContext RequestSnapshot(HttpContext context, CancellationToken token)
    {
        var source = context.Request;
        var snapshot = new DefaultHttpContext
        {
            RequestAborted = token,
            User = context.User,
            TraceIdentifier = context.TraceIdentifier,
            RequestServices = context.RequestServices,
            Items = new Dictionary<object, object?>(context.Items)
        };
        snapshot.Connection.RemoteIpAddress = context.Connection.RemoteIpAddress;
        snapshot.Connection.RemotePort = context.Connection.RemotePort;
        snapshot.Connection.LocalIpAddress = context.Connection.LocalIpAddress;
        snapshot.Connection.LocalPort = context.Connection.LocalPort;
        snapshot.Request.Method = source.Method;
        snapshot.Request.Scheme = source.Scheme;
        snapshot.Request.Protocol = source.Protocol;
        snapshot.Request.PathBase = source.PathBase;
        snapshot.Request.Path = source.Path;
        snapshot.Request.QueryString = source.QueryString;
        snapshot.Request.RouteValues = new(source.RouteValues);
        foreach (var header in source.Headers) snapshot.Request.Headers[header.Key] = header.Value;
        if (source.Body is MemoryStream body)
        {
            if (!body.TryGetBuffer(out var data)) data = new(body.ToArray());
            snapshot.Request.Body = new MemoryStream(data.Array!, data.Offset, data.Count, writable: false)
            {
                Position = body.Position
            };
        }
        return snapshot;
    }
}

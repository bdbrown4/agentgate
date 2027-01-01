using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol;
using ModelContextProtocol.AspNetCore;
using ModelContextProtocol.Server;

namespace AgentGate.Connect;

/// <summary>An explicit policy for an AgentGate tool.</summary>
public sealed class Access
{
    internal string[]? Scopes { get; }
    internal bool ReadOnly { get; }

    private Access(string[]? scopes, bool readOnly) => (Scopes, ReadOnly) = (scopes, readOnly);

    /// <summary>Allow anonymous callers at the gateway.</summary>
    public static Access Public(bool readOnly = false) => new(null, readOnly);

    /// <summary>Require every listed scope at the gateway. Hints never grant permission.</summary>
    public static Access Scoped(IEnumerable<string> scopes, bool readOnly = false)
    {
        ArgumentNullException.ThrowIfNull(scopes);
        var values = scopes.ToArray();
        if (values.Length is 0 or > 64 ||
            values.Distinct(StringComparer.Ordinal).Count() != values.Length ||
            values.Any(s => s is null || !Regex.IsMatch(s, @"\A[A-Za-z0-9][A-Za-z0-9._:-]{0,95}\z")))
            throw new ArgumentException("Expected unique, explicit scopes.", nameof(scopes));
        return new(values, readOnly);
    }
}

/// <summary>A startup-time registry of private ASP.NET Core tools and their gateway policies.</summary>
public sealed class ConnectServer
{
    private readonly string _namespace;
    private readonly string _tokenEnv;
    private readonly Dictionary<string, object> _rules = new(StringComparer.Ordinal);
    private readonly List<McpServerTool> _tools = [];
    private bool _sealed;

    /// <summary>Use an environment variable name. Exporting a source never reads the secret.</summary>
    public ConnectServer(string serviceNamespace, string tokenEnv)
    {
        if (!Regex.IsMatch(serviceNamespace, @"\A[A-Za-z0-9][A-Za-z0-9_-]{0,47}\z") ||
            serviceNamespace.Contains("__", StringComparison.Ordinal))
            throw new ArgumentException("Invalid namespace.", nameof(serviceNamespace));
        if (!Regex.IsMatch(tokenEnv, @"\AAGENTGATE_[A-Z][A-Z0-9_]{0,95}\z"))
            throw new ArgumentException("Expected an AGENTGATE_ environment variable.", nameof(tokenEnv));
        _namespace = serviceNamespace;
        _tokenEnv = tokenEnv;
    }

    /// <summary>Infer the input and structured output from a native method or lambda.</summary>
    public ConnectServer Tool(string name, string description, Access access, Delegate handler,
        bool rejectUnknownArguments = false)
    {
        ArgumentNullException.ThrowIfNull(access);
        ArgumentNullException.ThrowIfNull(handler);
        if (_sealed) throw new InvalidOperationException("Register all tools before exporting or serving.");
        if (_rules.Count >= 128 || _rules.ContainsKey(name) ||
            !Regex.IsMatch(name, @"\A[A-Za-z0-9][A-Za-z0-9_.-]{0,77}\z"))
            throw new ArgumentException("Invalid, duplicate or excess tool.", nameof(name));

        var tool = McpServerTool.Create(handler, new McpServerToolCreateOptions
        {
            Name = name,
            Description = description,
            UseStructuredContent = true,
            SerializerOptions = rejectUnknownArguments ? new JsonSerializerOptions(McpJsonUtilities.DefaultOptions)
            {
                UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
            } : null
        });
        if (rejectUnknownArguments)
        {
            // The .NET binder enforces this setting but omits it from the
            // inferred top-level schema. Publish the same rule to the gateway.
            var schema = JsonNode.Parse(tool.ProtocolTool.InputSchema.GetRawText())!.AsObject();
            schema["additionalProperties"] = false;
            tool.ProtocolTool.InputSchema = JsonSerializer.SerializeToElement(schema);
        }
        var rule = new Dictionary<string, object>();
        if (access.Scopes is { } scopes) rule["scopes"] = scopes;
        else rule["public"] = true;
        if (access.ReadOnly) rule["annotations"] = new { readOnlyHint = true };
        _rules.Add(name, rule);
        _tools.Add(tool);
        return this;
    }

    private void Seal()
    {
        if (_tools.Count == 0) throw new InvalidOperationException("Register a tool first.");
        _sealed = true;
    }

    /// <summary>Seal registration and export a local JSON source for review.</summary>
    public string Source(int port)
    {
        if (port is < 1 or > 65535) throw new ArgumentOutOfRangeException(nameof(port));
        Seal();
        return JsonSerializer.Serialize(new
        {
            @namespace = _namespace,
            url = $"http://127.0.0.1:{port}/mcp",
            allowLoopback = true,
            tokenEnv = _tokenEnv,
            tools = _rules
        }, new JsonSerializerOptions { WriteIndented = true });
    }

    /// <summary>Register the official stateless transport and tools before building the private application.</summary>
    public void AddTo(IServiceCollection services)
    {
        Seal();
        if (services.Any(item => item.ServiceType == typeof(ConnectServer)))
            throw new InvalidOperationException("Use one Connect server per private application.");
        services.AddSingleton(this);
        services.AddMcpServer().WithHttpTransport(o => o.SessionMode = HttpServerSessionMode.Stateless)
            .WithTools(_tools);
    }

    /// <summary>Protect every mapped MCP endpoint with a service bearer credential. Bind to loopback.</summary>
    public void Map(IEndpointRouteBuilder app)
    {
        if (!ReferenceEquals(app.ServiceProvider.GetService<ConnectServer>(), this))
            throw new InvalidOperationException("Call AddTo on the same application before Map.");
        var key = Environment.GetEnvironmentVariable(_tokenEnv);
        if (key is null || !Regex.IsMatch(key, @"\A[A-Za-z0-9._~+/-]{32,2048}={0,2}\z"))
            throw new InvalidOperationException("Missing or invalid Connect service credential.");
        var expected = Encoding.ASCII.GetBytes("Bearer " + key);
        IEndpointConventionBuilder endpoint = app.MapMcp("/mcp");
        // Protect the actual route endpoints, including path aliases handled by ASP.NET routing.
        endpoint.Finally(builder =>
        {
            var next = builder.RequestDelegate ?? throw new InvalidOperationException("Missing MCP delegate.");
            builder.RequestDelegate = async context =>
            {
                var headers = context.Request.Headers;
                if (headers.ContainsKey("Origin") || context.Request.Host.Host is not ("127.0.0.1" or "[::1]" or "localhost"))
                {
                    context.Response.StatusCode = StatusCodes.Status403Forbidden;
                    return;
                }
                var values = headers.Authorization;
                if (values.Count != 1 || !CryptographicOperations.FixedTimeEquals(
                        Encoding.UTF8.GetBytes(values[0] ?? string.Empty), expected))
                {
                    context.Response.Headers.WWWAuthenticate = "Bearer";
                    context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                    return;
                }
                await next(context);
            };
        });
    }
}

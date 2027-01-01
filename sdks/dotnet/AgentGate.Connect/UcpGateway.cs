using System.Diagnostics.CodeAnalysis;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

/// <summary>An intentional public error returned to the caller through either shopping binding.</summary>
public sealed class UcpError(int status, string code, string message) : Exception(message)
{
    /// <summary>HTTP status on the REST transport.</summary>
    public int Status { get; } = status;
    /// <summary>Stable public merchant error code.</summary>
    public string Code { get; } = code;
}

/// <summary>Additional MCP authentication. Every commerce call also requires merchant authorization.</summary>
public sealed record UcpAuth(GatewayKey[]? Keys = null, bool Required = false,
    Func<string, HttpContext, ValueTask<Principal?>>? Verify = null,
    Func<HttpContext, ValueTask<Principal?>>[]? Authenticators = null);

/// <summary>Return ranked public products for a trimmed query, or the complete snapshot for a null query.</summary>
public delegate ValueTask<JsonArray> UcpCatalog(string? query, CancellationToken token);

/// <summary>Experimental shopping endpoint with independent REST and MCP bindings, pinned to one profile revision.</summary>
public sealed partial class UcpGateway
{
    /// <summary>Bundled UCP shopping revision.</summary>
    public const string Version = "2026-08-25";
    private const string Namespace = "dev.ucp.shopping";
    private static readonly JsonObject Contracts = Load();
    private static JsonObject Load()
    {
        using var source = typeof(UcpGateway).Assembly.GetManifestResourceStream("AgentGate.Ucp.schema.json")!;
        var result = JsonNode.Parse(source)!.AsObject();
        if (Str(result["version"]) != Version) throw new InvalidDataException();
        return result;
    }
    private readonly string site;
    private readonly JsonObject pins = new(), providers = new(), profile;
    private readonly AgentGateway mcp;
    private readonly UcpCatalog? catalog;
    private readonly UcpCommerce? merchant;
    private readonly List<Operation> operations = [];
    private readonly Dictionary<string, UcpHandler> callbacks = [];
    private readonly bool handoff;
    private sealed record Operation(string Name, string Capability, string Path, string Method, bool Mutation,
        string? Body, JsonObject? Schema)
    {
        internal Regex Pattern { get; } = new(@"\A/ucp" + Path.Replace("{id}", "([^/]+)") + @"\z", RegexOptions.CultureInvariant);
    }
    private static void Require([DoesNotReturnIf(false)] bool ok)
    {
        if (!ok) throw new ArgumentException("Invalid UCP site, platform, handler or resource configuration");
    }
    private static string Origin(string s)
    {
        Require(Uri.TryCreate(s, UriKind.Absolute, out var u) && u.Host != "" &&
             (u.Scheme == "https" || u.Scheme == "http" && u.Host is "127.0.0.1" or "localhost" or "[::1]"));
        var origin = u.Scheme + "://" + u.Authority;
        Require(s == origin || s == origin + "/");
        return origin;
    }
    private static JsonObject Profile(IEnumerable<string> caps, string? site = null, JsonObject? handlers = null)
    {
        var result = Contracts["profile"]!.DeepClone().AsObject();
        var filtered = new JsonObject();
        foreach (var cap in caps.Distinct())
        {
            var k = Namespace + "." + cap;
            filtered[k] = result["capabilities"]![k]!.DeepClone();
        }
        result["capabilities"] = filtered;
        if (site != null)
            foreach (var item in result["services"]![Namespace]!.AsArray())
                item!["endpoint"] = site + (Str(item["transport"]) == "mcp" ? "/ucp/mcp" : "/ucp");
        result["payment_handlers"] = handlers?.DeepClone() ?? new JsonObject();
        return new JsonObject { ["ucp"] = result };
    }
    /// <summary>Return a fresh reference platform snapshot supporting search and lookup only.</summary>
    public static JsonObject CatalogPlatform() => Profile(["catalog.search", "catalog.lookup"]);
    private static bool HandlerId(string? s) => s is { Length: > 0 and <= 256 } && !s.Any(c => char.IsWhiteSpace(c) || c < ' ' || c == 127);
    private void Pin(JsonObject platforms, JsonObject? handlers)
    {
        Require(platforms.Count > 0);
        foreach (var (raw, doc) in platforms)
        {
            const string suffix = "/.well-known/ucp";
            Require(raw.EndsWith(suffix, StringComparison.Ordinal));
            var origin = Origin(raw[..^suffix.Length]);
            Require(origin + suffix == raw && (origin.StartsWith("https:") || site.StartsWith("http:")));
            var data = (doc as JsonObject)?["ucp"] as JsonObject;
            Require(data != null && Str(data["version"]) != null && data["services"] is JsonObject &&
                data["capabilities"] is JsonObject && data["payment_handlers"] is JsonObject);
            pins[raw] = data.DeepClone();
        }
        var ids = new HashSet<string>();
        foreach (var (name, values) in handlers ?? new())
        {
            var entries = values as JsonArray;
            Require(Regex.IsMatch(name, @"\A[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+\z", RegexOptions.NonBacktracking)
                   && entries is { Count: > 0 });
            Require(entries != null);
            JsonArray rows = [];
            foreach (var item in entries)
            {
                var h = item as JsonObject;
                Require(h != null && HandlerId(Str(h["id"])) && ids.Add(Str(h["id"])!) && Doctor.Revision(Str(h["version"])));
                foreach (var key in new[] { "spec", "schema" })
                    Require(Doctor.ProfileUrl(h[key], name) && Str(h[key])!.IndexOfAny(['?', '#']) < 0);
                rows.Add(new JsonObject
                {
                    ["id"] = Str(h["id"]),
                    ["version"] = Str(h["version"]),
                    ["spec"] = Str(h["spec"]),
                    ["schema"] = Str(h["schema"])
                });
            }
            providers[name] = rows;
        }
    }

    private JsonObject Negotiate(string platform, string transport, string resource)
    {
        if (pins[platform] is not JsonObject pin) throw new UcpError(403, "platform_unsupported", "Unrecognized UCP platform");
        if (Str(pin["version"]) != Version) throw new UcpError(400, "version_unsupported", "Unsupported UCP version");
        bool Supports(string group, string key) => pin[group]![key] is JsonArray entries && entries.OfType<JsonObject>().Any(v =>
            Str(v["version"]) == Version && (group != "services" || Str(v["transport"]) == transport) &&
            Doctor.ProfileUrl(v["schema"], key) && Doctor.ProfileUrl(v["spec"]));
        var cap = Namespace + "." + resource;
        if (!Supports("services", Namespace) || !Supports("capabilities", cap))
            throw new UcpError(400, "capabilities_incompatible", "No matching UCP binding or capability");
        var result = new JsonObject
        {
            ["version"] = Version,
            ["status"] = "success",
            ["capabilities"] = new JsonObject { [cap] = new JsonArray(new JsonObject { ["version"] = Version }) }
        };
        if (resource == "checkout")
        {
            var selected = new JsonObject();
            foreach (var (name, items) in providers)
            {
                if (pin["payment_handlers"]![name] is not JsonArray peers) continue;
                JsonArray matches = [];
                foreach (var h in items!.AsArray().OfType<JsonObject>())
                    if (peers.OfType<JsonObject>().Any(p => HandlerId(Str(p["id"])) && Str(p["version"]) == Str(h["version"]) &&
                        Str(p["schema"]) == Str(h["schema"]) && Str(p["spec"]) == Str(h["spec"]))) matches.Add(h.DeepClone());
                if (matches.Count > 0) selected[name] = matches;
            }
            result["payment_handlers"] = selected;
        }
        return result;
    }
    private static JsonObject ToolSchema(Operation op)
    {
        JsonArray needs = ["ucp-agent"];
        if (op.Mutation) needs.Add("idempotency-key");
        var fields = new JsonObject
        {
            ["meta"] = new JsonObject
            {
                ["type"] = "object",
                ["required"] = needs,
                ["properties"] = new JsonObject
                {
                    ["ucp-agent"] = new JsonObject
                    {
                        ["type"] = "object",
                        ["required"] = new JsonArray("profile"),
                        ["properties"] = new JsonObject { ["profile"] = new JsonObject { ["type"] = "string" } }
                    },
                    ["idempotency-key"] = new JsonObject { ["type"] = "string", ["format"] = "uuid" }
                }
            }
        };
        if (op.Body != null) fields[op.Body] = op.Schema!.DeepClone();
        if (op.Path.Contains("{id}")) fields["id"] = new JsonObject { ["type"] = "string", ["minLength"] = 1, ["maxLength"] = 256 };
        return new JsonObject
        {
            ["type"] = "object",
            ["properties"] = fields,
            ["additionalProperties"] = false,
            ["required"] = new JsonArray(fields.Select(p => (JsonNode?)JsonValue.Create(p.Key)).ToArray())
        };
    }

    /// <summary>Copy platform snapshots, validate all declared lifecycle methods and construct the shopping routes.</summary>
    public UcpGateway(string site, JsonObject platforms, UcpCatalog? catalog = null, UcpCommerce? commerce = null,
        JsonObject? paymentHandlers = null, UcpAuth? mcpAuth = null)
    {
        this.site = Origin(site);
        Require(paymentHandlers == null || commerce?.Checkout != null);
        this.catalog = catalog; merchant = commerce;
        Pin(platforms, paymentHandlers);
        if (commerce != null) handoff = Prepare(commerce);
        mcp = new AgentGateway(new("UCP shopping", this.site, BasePath: "/ucp", ServerName: "agentgate",
            Instructions: $"Use the pinned UCP version {Version}. See {this.site}/.well-known/ucp.",
            Disabled: ["aiCatalog", "a2a", "llmsTxt"], Keys: mcpAuth?.Keys, Required: mcpAuth?.Required ?? false,
            Authenticators: mcpAuth?.Authenticators, Verify: mcpAuth?.Verify,
            Validator: (s, v, output) => GatewaySchema.Validate(s, v, output) == null ? null : "Invalid UCP arguments"));
        foreach (var row in Contracts["operations"]!.AsArray().OfType<JsonObject>())
        {
            var name = Str(row["name"])!; var cap = Str(row["capability"])!;
            if (!callbacks.ContainsKey(name) && !(catalog != null && cap.StartsWith("catalog.", StringComparison.Ordinal))) continue;
            var schema = (name == "create_checkout" && commerce?.Cart == null ? Contracts["noCart"] : row["schema"]) as JsonObject;
            var op = new Operation(name, cap, Str(row["path"])!, Str(row["method"])!, (bool)row["mutation"]!, Str(row["body"]), schema);
            operations.Add(op);
            mcp.Tool(new(name, "UCP shopping: " + name.Replace('_', ' ') + ". Supply the platform profile in meta.",
                ToolSchema(op), (args, call) => ToolAsync(op, args, call), Public: true,
                Annotations: new JsonObject
                {
                    ["readOnlyHint"] = !op.Mutation,
                    ["destructiveHint"] = op.Mutation,
                    ["openWorldHint"] = true,
                    ["idempotentHint"] = !op.Mutation
                }));
        }
        Require(operations.Count > 0);
        profile = Profile(operations.Select(o => o.Capability), this.site, providers);
    }
}

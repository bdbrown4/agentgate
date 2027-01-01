using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using static AgentGate.Connect.ConnectPlan;

namespace AgentGate.Connect;

/// <summary>Read a data-only agentgate.config.json. The starter accepts no arbitrary code or secrets.</summary>
public sealed class PortableStarter
{
    private readonly GatewayOptions options;
    private readonly List<(string Id, string Name, int Price)> items = [];
    private readonly bool scoped;
    /// <summary>True when the protocol endpoints require a credential.</summary>
    public bool Protected => options.Required;
    /// <summary>The one built-in handler, or null for a starter with no tools.</summary>
    public string? ToolName { get; }

    /// <summary>Load and validate a starter. Pass only the value of AGENT_API_KEY as key.</summary>
    public PortableStarter(string path, string? key = null) : this(Read(path), key) { }

    /// <summary>Validate data and create a new file exclusively without persisting any credential.</summary>
    public static void Write(string path, JsonObject declaration)
    {
        var json = declaration.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
        Require(System.Text.Encoding.UTF8.GetByteCount(json) < 1 << 20);
        _ = new PortableStarter(JsonNode.Parse(json)!.AsObject(), "offline");
        var mode = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
        if (!OperatingSystem.IsWindows()) mode.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        using var file = new FileStream(path, mode);
        using var writer = new StreamWriter(file);
        writer.WriteLine(json);
    }

    private PortableStarter(JsonObject declaration, string? key)
    {
        var raw = Object(declaration, "version site auth starterTool a2aSkill catalog");
        Number(raw, "version", 1);
        var site = Object(raw["site"], "name url description");
        var name = Text(site["name"]);
        var origin = Address(site["url"], true).GetLeftPart(UriPartial.Authority);
        var description = !site.ContainsKey("description") || AgentGateway.Str(site["description"]) == "" ?
            "" : Text(site["description"], 1024);
        var auth = Text(raw["auth"]);
        Require(auth is "public" or "required" or "if-set");
        scoped = auth == "required";
        if (auth == "public") key = null;
        if (scoped || !string.IsNullOrEmpty(key)) Require(!string.IsNullOrWhiteSpace(key));
        ToolName = Text(raw["starterTool"]) switch
        {
            "catalog" => "search_products",
            "echo" => "echo",
            "none" => null,
            _ => throw new ArgumentException("Invalid starter tool")
        };
        var skill = (bool)raw["a2aSkill"]!;
        HashSet<string> ids = new(StringComparer.Ordinal);
        foreach (var row in Items(raw, "catalog"))
        {
            var obj = Object(row, "id name price");
            var id = Text(obj["id"]);
            var title = Text(obj["name"]);
            double n = (double)obj["price"]!;
            Require(ids.Add(id) && n >= 0 && n <= 1000000000 && Math.Floor(n) == n);
            items.Add((id, title, (int)n));
        }
        var skills = new JsonArray();
        if (skill) skills.Add(new JsonObject
        {
            ["id"] = "main",
            ["name"] = name,
            ["description"] = description == "" ? "Answer questions about the site." : description
        });
        options = new(name, origin, description,
            Required: !string.IsNullOrEmpty(key), Keys: string.IsNullOrEmpty(key) ? [] : [new(key, "default", scoped ? ["starter:read"] : [])],
            Guides: new(true, true, true, true), WebMcp: new("omit"),
            A2A: new(Skills: skills, OnMessage: (_, _) => ValueTask.FromResult(new JsonObject
            {
                ["kind"] = "message",
                ["messageId"] = Guid.NewGuid().ToString(),
                ["role"] = "agent",
                ["parts"] = new JsonArray(new JsonObject { ["kind"] = "text", ["text"] = "Thanks for the message." })
            })));
    }

    /// <summary>Register the built-in read-only handlers and public guide.</summary>
    public AgentGateway Gateway(IPEndPoint? listener = null)
    {
        var g = new AgentGateway(LocalListener(options, listener));
        if (ToolName != null)
        {
            bool search = ToolName == "search_products";
            var field = search ? "query" : "text";
            var input = new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray(JsonValue.Create(field)),
                ["properties"] = new JsonObject { [field] = new JsonObject { ["type"] = "string" } }
            };
            ValueTask<JsonObject> Invoke(JsonObject args, CallContext _)
            {
                var value = (string)args[field]!;
                if (search)
                {
                    var hits = items.Where(p => p.Name.Contains(value, StringComparison.OrdinalIgnoreCase))
                        .Select(p => $"{p.Id}: {p.Name} - ${p.Price}");
                    value = string.Join("\n", hits);
                    if (value == "") value = "No products match.";
                }
                return ValueTask.FromResult(new JsonObject
                {
                    ["content"] = new JsonArray(new JsonObject
                    {
                        ["type"] = "text",
                        ["text"] = value
                    })
                });
            }
            g.Tool(new(ToolName, search ? "Search the product catalog (read-only)." : "Return the text it was given.",
                input, Invoke, Public: !scoped, Scopes: scoped ? ["starter:read"] : null));
        }
        AddHome(g, true, true);
        return g;
    }

    /// <summary>Write the starter configuration summary without keys. Return any setup problems.</summary>
    public string[] Report(TextWriter output)
    {
        string policy = scoped ? "scopes: starter:read" : "public";
        output.WriteLine($"site        {options.Name} ({options.Url})");
        output.WriteLine("interfaces  mcp, a2a, llms.txt, ai-catalog");
        output.WriteLine("auth        " + (Protected ? "1 API key(s): default" : "no identity source"));
        output.WriteLine("access      explicit tool policies");
        output.WriteLine("tools       " + (ToolName == null ? "none" : $"{ToolName} ({policy})"));
        List<string> problems = [];
        if (options.Name == "My Company") problems.Add("Replace the placeholder site.name");
        if (options.Url is "https://example.com" or "https://www.example.com") problems.Add("Replace the placeholder site.url");
        if (ToolName == null) problems.Add("no MCP tools are registered");
        return [.. problems];
    }
}

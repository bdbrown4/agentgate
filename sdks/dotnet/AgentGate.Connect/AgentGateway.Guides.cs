using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

/// <summary>Host-authored public copy. Keep secrets and private user data out of facts.</summary>
public sealed record PublicGuideFact(string Title, string Body);
/// <summary>A link and optional note for a minimal llms.txt document.</summary>
public sealed record GuideLink(string Title, string Url, string? Note = null);

public sealed partial class AgentGateway
{
    private static string OneLine(string s) => Regex.Replace(s, @"\s+", " ").Trim();

    internal static string CleanMetadata(string text, int limit = 2048)
    {
        if (text.Length > limit) text = text[..limit];
        if (text.Length > 0 && char.IsHighSurrogate(text[^1])) text = text[..^1];
        return Regex.Replace(text, @"[\s\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]+", " ").Trim();
    }

    private static string GuideMd(string value, int limit = 2048)
    {
        var text = Regex.Replace(CleanMetadata(value, limit), @"([\\`*\[\]<>#|~&!])", @"\$1");
        return Regex.Replace(text, @"(^|\W)_(?=\S)|_(?=\W|$)", m => m.Value[..^1] + "\\_", RegexOptions.ECMAScript);
    }

    /// <summary>Snapshot the metadata visible to anonymous visitors. Handler access is checked again at request time.</summary>
    public JsonObject BuildPublicDescription(IEnumerable<PublicGuideFact>? facts = null)
    {
        var tools = new JsonArray();
        var guides = new JsonObject();
        var rows = new JsonArray();
        var d = new JsonObject
        {
            ["name"] = options.Name,
            ["description"] = options.Description,
            ["canonicalUrl"] = options.Url + (options.BasePath == "" ? "/" : options.BasePath),
            ["guides"] = guides,
            ["tools"] = tools,
            ["facts"] = rows
        };
        void Add(string name, string body) => rows.Add(new JsonObject { ["title"] = OneLine(name), ["body"] = OneLine(body) });
        if (options.Guides!.Facts != null)
            foreach (var (title, body) in options.Guides.Facts) Add(title, body);
        if (facts != null) foreach (var f in facts) Add(f.Title, f.Body);
        if (Enabled("mcp"))
        {
            d["mcp"] = new JsonObject { ["endpoint"] = Absolute("/mcp"), ["transport"] = "streamable-http" };
            foreach (var t in Visible("tools").OfType<JsonObject>())
            {
                var row = new JsonObject
                {
                    ["name"] = Str(t["name"]),
                    ["description"] = Str(t["description"]) ?? "",
                    ["browser"] = true,
                    ["requiresApproval"] = (bool?)t["requiresApproval"] == true
                };
                if ((Str(t["title"]) ?? Str(t["annotations"]?["title"])) is string title) row["title"] = title;
                tools.Add(row);
            }
        }
        if (Enabled("a2a")) d["a2a"] = new JsonObject { ["endpoint"] = Absolute("/a2a") };
        if (Enabled("aiCatalog")) d["catalog"] = Absolute(CatalogPath);
        if (options.Guides.Agents) guides["agents"] = Absolute("/agents");
        if (options.Guides.AgentsMarkdown) guides["agentsMarkdown"] = Absolute("/agents.md");
        if (Enabled("llmsTxt")) guides["llmsTxt"] = Absolute("/llms.txt");
        return d;
    }

    private static List<string> StartGuide(string name, string? description)
    {
        var lines = new List<string> { "# " + name, "" };
        if (!string.IsNullOrEmpty(description)) lines.AddRange(["> " + description, ""]);
        return lines;
    }

    /// <summary>Render a minimal, host-owned Markdown link map.</summary>
    public static string RenderLlmsTxt(string name, string? description = null, IEnumerable<GuideLink>? links = null)
    {
        var lines = StartGuide(name, description);
        var rows = links?.ToArray() ?? [];
        if (rows.Length != 0)
        {
            lines.AddRange(["## Links", ""]);
            foreach (var l in rows) lines.Add($"- [{l.Title}]({l.Url})" + (string.IsNullOrEmpty(l.Note) ? "" : ": " + l.Note));
            lines.Add("");
        }
        return string.Join("\n", lines);
    }

    private static string Notes(JsonObject tool, Func<string, string> render)
    {
        var notes = new List<string>();
        if (Str(tool["description"]) is { Length: > 0 } text) notes.Add(render(text));
        if ((bool?)tool["browser"] == true) notes.Add("browser agents");
        if ((bool?)tool["requiresApproval"] == true) notes.Add("needs approval");
        return notes.Count == 0 ? "" : ": " + string.Join(" - ", notes);
    }
    private static (string Name, string? Url)[] GuideLinks(JsonObject d) =>
        [("Agents page",Str(d["guides"]?["agents"])),("Agents guide (Markdown)",Str(d["guides"]?["agentsMarkdown"])),
         ("llms.txt",Str(d["guides"]?["llmsTxt"])),("AI Catalog",Str(d["catalog"]))];

    private static string GuideText(JsonObject d, bool llms)
    {
        var lines = StartGuide((string)d["name"]!, Str(d["description"]));
        if (!llms) lines.AddRange(["Canonical URL: " + Str(d["canonicalUrl"]), ""]);
        var connect = new List<string>();
        string? mcp = Str(d["mcp"]?["endpoint"]);
        if (mcp != null) connect.Add($"- MCP server: {mcp} ({d["mcp"]!["transport"]}, Streamable HTTP)");
        if (d["a2a"] != null) connect.Add("- A2A agent: " + Str(d["a2a"]!["endpoint"]));
        if (d["catalog"] != null) connect.Add("- AI Catalog: " + Str(d["catalog"]));
        if (connect.Count > 0)
        {
            lines.AddRange(["## Connect", "", .. connect, ""]);
            if (!llms) lines.AddRange(["Agents start at these endpoints; every tool is listed below.", ""]);
        }
        lines.AddRange(["## Tools", ""]);
        var tools = d["tools"]!.AsArray();
        foreach (var t in tools.OfType<JsonObject>())
        {
            string name = GuideMd((string)t["name"]!, 256), label = name;
            if (Str(t["title"]) is { Length: > 0 } title && title != Str(t["name"])) label += " (" + GuideMd(title, 256) + ")";
            label += Notes(t, s => GuideMd(s));
            if (llms) label = "[" + name + "]" + (mcp == null ? "" : "(" + mcp + ")") + ": " + label;
            lines.Add("- " + label);
        }
        if (tools.Count == 0) lines.Add("No tools are public." + (llms ? "" : " Agents can still read this guide."));
        lines.Add("");
        if (d["facts"] is JsonArray { Count: > 0 } facts)
        {
            lines.AddRange(["## Host facts", ""]);
            foreach (var f in facts.OfType<JsonObject>()) lines.Add($"- **{f["title"]}**: {f["body"]}");
            lines.Add("");
        }
        var links = GuideLinks(d).Take(llms ? 2 : 4).Where(l => l.Url != null).Select(l => $"- [{l.Name}]({l.Url})").ToArray();
        if (links.Length > 0) lines.AddRange([llms ? "## Guides" : "## Links", "", .. links, ""]);
        return string.Join("\n", lines);
    }
    /// <summary>Render the full agent guide as Markdown.</summary>
    public static string RenderAgentsMarkdown(JsonObject description) => GuideText(description, false);
    /// <summary>Render the rich llms.txt guide.</summary>
    public static string RenderLlmsTxtGuide(JsonObject description) => GuideText(description, true);

    /// <summary>Render the static, script-free HTML guide.</summary>
    public static string RenderAgentsPage(JsonObject d)
    {
        static string E(JsonNode? value) => EscapeHtml(Str(value) ?? "");
        static string Section(string name, string body) => body == "" ? "" : $"<section>\n<h2>{name}</h2>\n{body}\n</section>\n";
        var connect = new List<string>();
        if (d["mcp"] != null) connect.Add($"<p><strong>MCP server:</strong> <code>{E(d["mcp"]!["endpoint"])}</code> (Streamable HTTP)</p>");
        if (d["a2a"] != null) connect.Add($"<p><strong>A2A agent:</strong> <code>{E(d["a2a"]!["endpoint"])}</code></p>");
        if (d["catalog"] != null) connect.Add($"<p><strong>AI Catalog:</strong> <a href=\"{E(d["catalog"])}\">{E(d["catalog"])}</a></p>");
        connect.Add("<p>Agents connect to the endpoints above; the tools below are what an anonymous caller can already discover.</p>");
        var entries = new List<string>();
        foreach (var t in d["tools"]!.AsArray().OfType<JsonObject>())
        {
            var label = E(t["name"]);
            if (Str(t["title"]) is { Length: > 0 } title && title != Str(t["name"]))
                label += " <span class=\"title\">(" + EscapeHtml(title) + ")</span>";
            entries.Add("<li><code>" + label + "</code>" + Notes(t, s => EscapeHtml(OneLine(s))) + "</li>");
        }
        var tools = entries.Count == 0 ? "<p>No tools are public. Agents can still read this guide.</p>" :
            "<ul>\n" + string.Join("\n", entries) + "\n</ul>";
        var rows = d["facts"]!.AsArray().OfType<JsonObject>().Select(f => $"<dt>{E(f["title"])}</dt>\n<dd>{E(f["body"])}</dd>").ToArray();
        var facts = rows.Length == 0 ? "" : "<dl>\n" + string.Join("\n", rows) + "\n</dl>";
        var links = GuideLinks(d).Skip(1).Where(l => l.Url != null).Select(l => $"<a href=\"{EscapeHtml(l.Url!)}\">{l.Name}</a>").ToArray();
        var canonical = E(d["canonicalUrl"]);
        var footer = links.Length == 0 ? canonical : string.Join(" · ", links);
        var name = E(d["name"]);
        var description = string.IsNullOrWhiteSpace(Str(d["description"])) ? $"Agent guide for {name}." : E(d["description"]);
        return string.Join("\n", new string[] {
            "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
            $"<title>Agents · {name}</title>",$"<meta name=\"description\" content=\"{description}\">",
            $"<link rel=\"canonical\" href=\"{canonical}\">",
            "<style>\nbody { font: 16px/1.55 system-ui, sans-serif; max-width: 46rem; margin: 3rem auto; padding: 0 1.25rem; color: #1b1b1f; }\nh1 { font-size: 2rem; margin-bottom: 0.25rem; }\nh2 { font-size: 1.15rem; margin-top: 2rem; border-bottom: 1px solid #ddd; padding-bottom: 0.25rem; }\ncode { background: #f3f3f5; padding: 0.1rem 0.3rem; border-radius: 4px; }\n.title { color: #555; }\nfooter { margin-top: 3rem; font-size: 0.9rem; color: #555; }\n</style>",
            "</head>","<body>","<main>",$"<h1>{name}</h1>",Str(d["description"]) is {Length:>0}?$"<p>{description}</p>":"",
            "<p>This guide describes what the site exposes to AI agents.</p>", Section("Connect",string.Join("\n",connect)),
            Section("Tools",tools),Section("Host facts",facts),"<footer>"+footer+"</footer>","</main>","</body>","</html>",""});
    }

    /// <summary>Render the currently configured public Markdown document.</summary>
    public string AgentsMarkdown(bool llms = false)
    {
        if (!llms || options.Guides!.LlmsTxt) return GuideText(BuildPublicDescription(), llms);
        var links = new List<GuideLink>();
        foreach (var (key, label, path, note) in new[] {
            ("mcp","MCP server","/mcp","tools for agents, Streamable HTTP"),
            ("mcp","WebMCP script","/webmcp.js","registers our tools with in-browser agents"),
            ("a2a","A2A agent","/a2a","delegate tasks to our agent"),
            ("aiCatalog","AI Catalog","/.well-known/ai-catalog.json","machine-readable index of everything we expose"),
        }) if (Enabled(key)) links.Add(new(label, Absolute(path), note));
        return RenderLlmsTxt(options.Name, options.Description, links);
    }

    /// <summary>Render a page for anonymous visitors.</summary>
    public string AgentsPage() => RenderAgentsPage(BuildPublicDescription());
}

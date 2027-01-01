using System.Text.Json.Nodes;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private sealed class DiscoveryUnsupported : Exception;
    private static bool LegacyOffered(JsonNode? value) =>
        value is JsonArray versions &&
        versions.All(v => Nonblank(v) && string.CompareOrdinal(Text(v), Modern) < 0) &&
        versions.Any(v => Revisions.Contains(Text(v)));

    private abstract class Channel
    {
        private int id;
        public string? Protocol { get; set; }
        public string? Session { get; protected set; }
        public int Denied { get; protected set; }

        protected abstract Task<JsonObject?> Exchange(JsonObject message, int? requestId, CancellationToken cancel);

        public async Task<JsonObject> Request(string method, JsonObject args, CancellationToken token)
        {
            if (method == "server/discover" || Protocol == Modern)
                args["_meta"] = new JsonObject
                {
                    ["io.modelcontextprotocol/protocolVersion"] = Modern,
                    ["io.modelcontextprotocol/clientCapabilities"] = new JsonObject()
                };
            var message = new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = ++id,
                ["method"] = method,
                ["params"] = args
            };
            return await Exchange(message, id, token) ?? throw new InvalidDataException();
        }

        public Task Initialized(CancellationToken cancel) => Exchange(
            new JsonObject { ["jsonrpc"] = "2.0", ["method"] = "notifications/initialized" }, null, cancel);

        protected static JsonObject? Unpack(JsonNode? data, int expectedId)
        {
            if (data is not JsonObject msg || Text(msg["jsonrpc"]) != "2.0") throw new InvalidDataException();
            if (msg.ContainsKey("method") || Number(msg["id"]) != expectedId) return null;
            if (msg.ContainsKey("error"))
            {
                if (msg.ContainsKey("result") || msg["error"] is not JsonObject error) throw new InvalidDataException();
                if (Number(error["code"]) is double code && Math.Abs(code) <= 9007199254740991d &&
                    code == Math.Truncate(code) && Text(error["message"]) != null &&
                    (code != -32022 || LegacyOffered((error["data"] as JsonObject)?["supported"])))
                    throw new DiscoveryUnsupported();
                throw new InvalidDataException();
            }
            return msg["result"] as JsonObject ?? throw new InvalidDataException();
        }
    }

    private static async Task<JsonObject> Handshake(Channel channel, bool legacy, CancellationToken token)
    {
        JsonObject? info = null;
        if (!legacy)
        {
            try { info = await channel.Request("server/discover", new(), token); }
            catch (DiscoveryUnsupported) { }
            catch (OperationCanceledException) when (!token.IsCancellationRequested) { }
        }
        if (info != null && LegacyOffered(info["supportedVersions"])) info = null;
        if (info is not null)
        {
            Require(info["supportedVersions"] is JsonArray versions && versions.All(Nonblank) &&
                Contains(versions, Modern) && Optional(info, "protocolVersion", Modern)
                && Optional(info, "resultType", "complete"));
            channel.Protocol = Modern;
        }
        else
        {
            info = await channel.Request("initialize", new()
            {
                ["protocolVersion"] = Revisions[0],
                ["capabilities"] = new JsonObject(),
                ["clientInfo"] = new JsonObject { ["name"] = "agentgate-doctor-dotnet", ["version"] = Version }
            }, token);
            channel.Protocol = Text(info["protocolVersion"]);
            Require(Revisions.Contains(channel.Protocol));
        }
        Require(info["capabilities"] is JsonObject c && (!c.ContainsKey("tools") || c["tools"] is JsonObject)
            && (!info.ContainsKey("instructions") || Text(info["instructions"]) is not null));
        Require(!info.ContainsKey("_meta") || info["_meta"] is JsonObject);
        var meta = info["_meta"] as JsonObject;
        var server = info.ContainsKey("serverInfo") ? info["serverInfo"] : meta?["io.modelcontextprotocol/serverInfo"];
        if (channel.Protocol != Modern || info.ContainsKey("serverInfo") || meta?.ContainsKey("io.modelcontextprotocol/serverInfo") == true)
            Require(server is JsonObject obj && Nonblank(obj["name"]) && Text(obj["version"]) != null);
        if (channel.Protocol != Modern) await channel.Initialized(token);
        return info;
    }

    private static async Task<List<JsonObject>> ListTools(Channel channel, CancellationToken token)
    {
        string? cursor = null;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var tools = new List<JsonObject>();
        for (int i = 0; i < 20; i++)
        {
            var args = new JsonObject();
            if (cursor != null) args["cursor"] = cursor;
            var result = await channel.Request("tools/list", args, token);
            if (result["tools"] is not JsonArray page || tools.Count + page.Count > 4096 ||
                !Optional(result, "resultType", "complete")) throw new InvalidDataException();
            if (channel.Protocol == Modern)
                Require(Number(result["ttlMs"]) is double n && n >= 0 && Math.Truncate(n) == n
                    && Text(result["cacheScope"]) is "public" or "private");
            foreach (var t in page) tools.Add(t as JsonObject ?? throw new InvalidDataException());
            if (!result.ContainsKey("nextCursor")) return tools;
            cursor = Text(result["nextCursor"]);
            Require(cursor is { Length: > 0 and <= 4096 } && seen.Add(cursor));
        }
        throw new InvalidDataException();
    }

    private Dictionary<string, JsonObject> InspectTools(DoctorReport report, JsonObject info,
        List<JsonObject> raw, bool modern)
    {
        var tools = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        bool schemas = true, descriptions = true, missing = false, hints = true, conflict = false, names = true;
        bool stdio = report.Transport == "stdio";
        int read = 0, other = 0;
        string[] hintNames = ["readOnlyHint", "destructiveHint", "openWorldHint", "idempotentHint"];
        foreach (var t in raw)
        {
            var name = Text(t["name"]) ?? "";
            bool valid = stdio ? ToolName.IsMatch(name) : name.Length != 0 &&
                !name.Any(c => char.IsWhiteSpace(c) || char.IsControl(c) || char.GetUnicodeCategory(c) ==
                    System.Globalization.UnicodeCategory.Format);
            if (!valid || !tools.TryAdd(name, t))
            {
                names = false;
                continue;
            }
            schemas &= t["inputSchema"] is JsonObject input && Text(input["type"]) == "object" && Schema(input);
            if (t.ContainsKey("outputSchema"))
                schemas &= t["outputSchema"] is JsonObject output && (modern || Text(output["type"]) == "object") && Schema(output);
            descriptions &= (!t.ContainsKey("description") || Text(t["description"]) != null)
                && (!t.ContainsKey("title") || Text(t["title"]) != null);
            missing |= !Nonblank(t["description"]);
            if (t["annotations"] is JsonObject a)
            {
                hints &= (!a.ContainsKey("title") || Text(a["title"]) != null)
                    && hintNames.All(k => !a.ContainsKey(k) || Flag(a[k]) != null);
                if (Flag(a["readOnlyHint"]) == true)
                {
                    read++;
                    conflict |= Flag(a["destructiveHint"]) == true;
                }
                else if (hintNames.Any(a.ContainsKey)) other++;
            }
            else if (t.ContainsKey("annotations")) hints = false;
        }
        Require(stdio || (schemas && descriptions && hints && names));
        report.Listed = tools.Keys.ToArray();
        var listing = names ? Status(!stdio || !tools.Keys.Any(n => n.Contains('/') || n.Contains(':')), "warn") : "fail";
        report.Add("mcp.tools-list", listing, $"{tools.Count} tools");
        if (tools.Count > 0 && report.Transport == "stdio")
        {
            report.Add("mcp.schemas", Status(schemas));
            report.Add("mcp.descriptions", descriptions ? Status(!missing, "warn") : "fail");
            report.Add("mcp.annotations", hints ? Status(!conflict, "warn") : "fail",
                $"{read} marked read-only, {other} with other hints, {tools.Count - read - other} using MCP defaults");
        }
        if (CompactGuidance(tools, Text(info["instructions"]) ?? "") is bool compact)
            report.Add("mcp.compact-guidance", Status(compact, "warn"));
        if (expected.Length > 0) report.Add("mcp.expected-tools", Status(expected.All(tools.ContainsKey)));
        return tools;
    }

    private async Task<Dictionary<string, JsonObject>> InspectMcp(DoctorReport report, Channel channel, bool legacy,
        List<Case> plan, CancellationToken token)
    {
        string stage = "mcp.handshake";
        JsonObject? quality = null;
        if (plan.Count > 0 && plan[0].Expect.ContainsKey("search"))
        {
            quality = NewQuality(plan.Count);
            report.Assessments = new JsonObject { ["searchQuality"] = quality };
        }
        try
        {
            var info = await Handshake(channel, legacy, token);
            bool modern = channel.Protocol == Modern;
            report.Handshake = new JsonObject
            {
                ["method"] = modern ? "server/discover" : "initialize",
                ["protocolVersion"] = channel.Protocol
            };
            if (report.Transport != "stdio")
            {
                report.Handshake["session"] = channel.Session != null;
                var server = info["serverInfo"] ?? info["_meta"]?["io.modelcontextprotocol/serverInfo"];
                if (Text(server?["name"]) is { Length: > 0 and <= 128 } name &&
                    !name.Any(c => char.IsControl(c) || char.GetUnicodeCategory(c) is System.Globalization.UnicodeCategory.Format
                        or System.Globalization.UnicodeCategory.LineSeparator or System.Globalization.UnicodeCategory.ParagraphSeparator))
                    report.Handshake["serverName"] = name;
            }
            report.Add(stage, "pass", channel.Protocol);
            stage = "mcp.tools-list";
            if (info["capabilities"]?["tools"] == null)
            {
                report.Add(stage, "skip", "No tools capability");
                if (plan.Count + expected.Length > 0) report.Add("mcp.expected-tools", "fail");
                return [];
            }
            var tools = InspectTools(report, info, await ListTools(channel, token), modern);
            if (plan.Count == 0 || !report.Ok) return tools;
            stage = "mcp.preflight";
            if (quality != null && !plan.All(c => tools.TryGetValue(c.Name, out var tool)
                && tool["annotations"] is JsonObject hints && Flag(hints["readOnlyHint"]) == true
                && Flag(hints["destructiveHint"]) != true))
            {
                report.Add(stage, "fail", "Search cases require an explicitly read-only tool without a destructive hint");
                return tools;
            }
            if (!plan.All(c => tools.TryGetValue(c.Name, out var t) && Accepts(t["inputSchema"], c.Args)))
            {
                report.Add(stage, "fail", "No calls sent");
                return tools;
            }
            foreach (var c in plan)
            {
                stage = "mcp.case." + ++report.ToolCalls;
                var result = await channel.Request("tools/call", new JsonObject
                {
                    ["name"] = c.Name,
                    ["arguments"] = c.Args.DeepClone()
                }, token);
                bool pass = Matches(result, c.Expect, modern);
                if (pass && quality != null)
                {
                    var issues = ScoreLocalSearch(quality, c.Expect["search"]!.AsObject(), result["structuredContent"]);
                    if (issues == null) { report.Add(stage, "fail", "Invalid search results"); break; }
                    report.Add(stage, Status(issues.Count == 0), issues.Count == 0 ? "Search matched" : string.Join(", ", issues));
                    continue;
                }
                report.Add(stage, Status(pass), pass ? "Expectations matched" : "Result mismatch or tool error");
                if (!pass) break;
            }
            return tools;
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            report.Incomplete = e is OperationCanceledException or IOException or HttpRequestException;
            report.Add(stage, "fail", report.Incomplete ? "Transport unavailable or request deadline reached"
                : "Invalid or rejected MCP exchange");
            return [];
        }
        finally
        {
            for (int i = report.ToolCalls + 1; i <= plan.Count; i++) report.Add($"mcp.case.{i}", "skip");
        }
    }
}

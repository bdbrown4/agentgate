using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    // Only booleans, counts and local labels enter these strings. A remote
    // endpoint cannot embed a URL, credential or response body in the summary.
    private static void Assess(DoctorReport report, string outcome, List<string>? signals = null,
        string html = "skip", string md = "skip", string llms = "skip", bool expected = false)
    {
        static string Pointer(string key) => key switch
        {
            "url" => "absolute URL",
            "path" => "relative path",
            "link" => "link target only",
            "none" => "no endpoint",
            "skip" => "not checked",
            _ => "unavailable"
        };
        static string Signal(string key) => key switch
        {
            "head-metadata" => "HTML head",
            "http-header" => "HTTP Link",
            "ai-catalog" => "linked AI Catalog",
            _ => "linked server card"
        };
        signals ??= [];
        var skipped = outcome switch
        {
            "disabled" => "MCP checks disabled.",
            "incomplete" => "The homepage could not be read.",
            "no-endpoint" => "No MCP endpoint to verify.",
            _ => null
        };
        var machine = new JsonObject { ["signals"] = JsonSerializer.SerializeToNode(signals) };
        if (outcome is "disabled" or "incomplete")
        {
            machine["status"] = "skip";
            machine["summary"] = skipped;
        }
        else if (signals.Count > 0)
        {
            machine["status"] = "pass";
            machine["summary"] = "MCP advertised via " + string.Join(", ", signals.Select(Signal)) + ".";
        }
        else
        {
            machine["status"] = "warn";
            machine["summary"] = "No explicit metadata or linked card identifies the MCP server.";
            machine["guidance"] = "Publish rel=\"mcp\" in the HTML head or HTTP Link header, or link an AI Catalog with a connection card.";
        }
        var visible = html == "url" || md == "url";
        if (skipped != null) html = md = llms = "skip";
        var text = new JsonObject
        {
            ["html"] = html,
            ["markdown"] = md,
            ["llmsTxt"] = llms,
            ["status"] = skipped == null ? Status(visible, "warn") : "skip",
            ["summary"] = skipped ?? $"HTML: {Pointer(html)}, Markdown: {Pointer(md)}, llms.txt: {Pointer(llms)}."
        };
        if (!visible && skipped == null)
            text["guidance"] = "Print the full MCP URL in homepage text or Markdown. Readers can discard link targets."
                + (md == "skip" ? " Use --front-door to check negotiated Markdown." : "");
        var conn = new JsonObject { ["status"] = "fail", ["outcome"] = outcome };
        var stage = report.Handshake == null ? "The MCP handshake" : "tools/list";
        switch (outcome)
        {
            case "disabled" or "incomplete" or "no-endpoint":
                conn["status"] = "skip";
                conn["summary"] = skipped;
                break;
            case "off-origin":
                conn["status"] = "skip";
                conn["summary"] = "The advertised remote is outside the allowed origin.";
                conn["guidance"] = "Confirm the intended server origin before allowing cross-origin probes.";
                break;
            case "ready":
                var count = report.Listed.Count;
                conn["status"] = "pass";
                conn["summary"] = $"{report.Handshake?["method"]} and tools/list succeeded for this caller ({count} {(count == 1 ? "tool" : "tools")}).";
                break;
            case "no-tools":
                conn["status"] = expected ? "fail" : "skip";
                conn["summary"] = "The server answered the handshake without declaring a tools capability. Doctor skipped tools/list.";
                break;
            case "unauthorized" or "forbidden":
                conn["summary"] = $"{stage} did not complete. The server returned HTTP {(outcome == "unauthorized" ? 401 : 403)}.";
                conn["guidance"] = "Check the intended access policy and retry with authorized credentials if required.";
                break;
            default:
                conn["summary"] = stage + " failed for this caller.";
                conn["guidance"] = report.Handshake == null ? "Check the endpoint and supported MCP versions." : "Check the tools/list response and pagination.";
                break;
        }
        report.Assessments = new JsonObject
        {
            ["machineReadable"] = machine,
            ["textOnly"] = text,
            ["connection"] = conn,
            ["clientNote"] = "Clients decide which servers to offer or use. A user or administrator may need to configure or approve the connection."
        };
    }
}

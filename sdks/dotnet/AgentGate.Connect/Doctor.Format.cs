using System.Text;

namespace AgentGate.Connect;

public sealed partial class DoctorReport
{
    /// <summary>Render the findings, advisory assessments and a preview of the listed tool names for a human reader.</summary>
    public string Format()
    {
        var lines = new StringBuilder("agentgate doctor ").AppendLine(Url ?? "- local MCP over stdio");
        if (Assessments?["searchQuality"] is { } quality) lines.AppendLine(Doctor.FormatSearchQuality(quality));
        if (Assessments?["machineReadable"] != null)
        {
            lines.AppendLine($"origin {Origin}").AppendLine().AppendLine("MCP assessments (advisory)");
            foreach (var (id, title) in new[] {
                ("machineReadable", "Machine-readable discovery"),
                ("textOnly", "Text-only discoverability"),
                ("connection", "Connection readiness")
            })
            {
                var item = Assessments[id];
                lines.AppendLine($"{item?["status"]?.ToString(),-5} {title} - {item?["summary"]}");
                if (item?["guidance"] is { } note) lines.AppendLine($"      {note}");
            }
            lines.AppendLine(Assessments["clientNote"]?.ToString()).AppendLine();
        }
        lines.AppendLine("Checks");
        foreach (var c in Checks)
        {
            lines.Append($"{c.Status,-5} {c.Id} - {c.Title}");
            if (c.Status != c.Observed) lines.Append($" - {c.Observed}");
            lines.AppendLine();
            if (c.Remediation != null)
                lines.AppendLine($"      Expected {c.Expected}").AppendLine($"      {c.Remediation}");
        }
        if (Listed.Count != 0)
        {
            lines.Append("Tools  ").AppendJoin(", ", Listed.Take(20).Select(name => DisplayText.Visible(name)));
            if (Listed.Count > 20) lines.Append(" ... (see --json)");
            lines.AppendLine();
        }
        int Count(string status) => checks.Count(c => c.Status == status);
        var result = Incomplete ? "INCOMPLETE" : Ok ? "PASS" : "FAIL";
        lines.Append($"{result} - {Count("pass")} passed, {Count("warn")} warning(s), {Count("fail")} failed, ");
        lines.Append($"{Count("skip")} skipped - {ToolCalls} business tool call{(ToolCalls == 1 ? "" : "s")} - {DurationMs} ms");
        return lines.ToString();
    }
}

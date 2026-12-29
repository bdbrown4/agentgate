package doctor

import (
	"fmt"
	"strings"
)

// String renders the redacted findings and advisory assessments for an operator.
// Use json.Marshal for the schema-versioned report used by automated checks.
func (r Report) String() string {
	var lines strings.Builder
	if r.URL != "" {
		fmt.Fprintf(&lines, "agentgate doctor %s\norigin %s\n\n", r.URL, r.Origin)
	} else {
		lines.WriteString("agentgate doctor - local MCP over stdio\n")
	}
	if q, ok := r.Assessments["searchQuality"].(*SearchQuality); ok {
		fmt.Fprintln(&lines, q)
	}
	if r.Assessments["machineReadable"] != nil {
		lines.WriteString("MCP assessments (advisory)\n")
		for _, section := range [][2]string{
			{"machineReadable", "Machine-readable discovery"},
			{"textOnly", "Text-only discoverability"},
			{"connection", "Connection readiness"},
		} {
			data := obj(r.Assessments[section[0]])
			fmt.Fprintf(&lines, "%-5v %s - %v\n", data["status"], section[1], data["summary"])
			if note, ok := data["guidance"].(string); ok && note != "" {
				fmt.Fprintf(&lines, "      %s\n", note)
			}
		}
		fmt.Fprintf(&lines, "%v\n\n", r.Assessments["clientNote"])
	}
	lines.WriteString("Checks\n")
	for _, f := range r.Checks {
		fmt.Fprintf(&lines, "%-5s %s - %s", f.Status, f.ID, f.Title)
		if f.Observed != f.Status {
			fmt.Fprintf(&lines, " - %s", f.Observed)
		}
		lines.WriteByte('\n')
		if f.Remediation != "" {
			fmt.Fprintf(&lines, "      Expected %s\n      %s\n", f.Expected, f.Remediation)
		}
	}
	if n := len(r.Tools.Listed); n > 0 {
		lines.WriteString("Tools  " + strings.Join(r.Tools.Listed[:min(n, 20)], ", "))
		if n > 20 {
			lines.WriteString(" ... (see --json)")
		}
		lines.WriteByte('\n')
	}
	plural := "s"
	if r.ToolCalls == 1 {
		plural = ""
	}
	status := [...]string{"PASS", "FAIL", "INCOMPLETE"}[r.ExitCode()]
	fmt.Fprintf(&lines, "%s - %d passed, %d warning(s), %d failed, %d skipped - %d business tool call%s - %d ms",
		status, r.Summary["pass"], r.Summary["warn"], r.Summary["fail"], r.Summary["skip"], r.ToolCalls, plural, r.DurationMS)
	return lines.String()
}

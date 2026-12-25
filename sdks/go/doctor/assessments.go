package doctor

import (
	"fmt"
	"strings"
)

// assess renders sanitized evidence. None of the server's URLs, text, or
// credential values are interpolated into an advisory message.
func (r *Report) assess(outcome string, signals []string, html, md, llms string, expected bool) {
	if signals == nil {
		signals = []string{}
	}
	reason := map[string]string{"disabled": "MCP checks disabled.", "incomplete": "The homepage could not be read.", "no-endpoint": "No MCP endpoint to verify."}[outcome]
	machine := object{"signals": signals}
	switch {
	case outcome == "disabled" || outcome == "incomplete":
		machine["status"], machine["summary"] = "skip", reason
	case len(signals) > 0:
		labels := map[string]string{"head-metadata": "HTML head", "http-header": "HTTP Link", "ai-catalog": "linked AI Catalog", "server-card": "linked server card"}
		parts := make([]string, 0, len(signals))
		for _, s := range signals {
			parts = append(parts, labels[s])
		}
		machine["status"], machine["summary"] = "pass", "MCP advertised via "+strings.Join(parts, ", ")+"."
	default:
		machine["status"], machine["summary"] = "warn", "No explicit metadata or linked card identifies the MCP server."
		machine["guidance"] = `Publish rel="mcp" in the HTML head or HTTP Link header, or link an AI Catalog with a connection card.`
	}
	available := html == "url" || md == "url"
	pointer := map[string]string{"url": "absolute URL", "path": "relative path", "link": "link target only", "none": "no endpoint", "skip": "not checked", "unavailable": "unavailable"}
	text := object{"html": html, "markdown": md, "llmsTxt": llms, "status": result(available, "warn"),
		"summary": fmt.Sprintf("HTML: %s, Markdown: %s, llms.txt: %s.", pointer[html], pointer[md], pointer[llms])}
	if reason != "" {
		text = object{"status": "skip", "summary": reason, "html": "skip", "markdown": "skip", "llmsTxt": "skip"}
	} else if !available {
		help := "Print the full MCP URL in homepage text or Markdown. Readers can discard link targets."
		if md == "skip" {
			help += " Use --front-door to check negotiated Markdown."
		}
		text["guidance"] = help
	}

	conn := object{"status": "fail", "outcome": outcome}
	stage := "The MCP handshake"
	if r.Handshake != nil {
		stage = "tools/list"
	}
	switch outcome {
	case "disabled", "incomplete", "no-endpoint":
		conn["status"], conn["summary"] = "skip", reason
	case "off-origin":
		conn["status"], conn["summary"] = "skip", "The advertised remote is outside the allowed origin."
		conn["guidance"] = "Confirm the intended server origin before allowing cross-origin probes."
	case "ready":
		n := len(r.Tools.Listed)
		noun := "tools"
		if n == 1 {
			noun = "tool"
		}
		conn["status"], conn["summary"] = "pass", fmt.Sprintf("%s and tools/list succeeded for this caller (%d %s).", r.Handshake["method"], n, noun)
	case "no-tools":
		if !expected {
			conn["status"] = "skip"
		}
		conn["summary"] = "The server answered the handshake without declaring a tools capability. Doctor skipped tools/list."
	case "unauthorized", "forbidden":
		code := 401
		if outcome == "forbidden" {
			code = 403
		}
		conn["summary"] = fmt.Sprintf("%s did not complete. The server returned HTTP %d.", stage, code)
		conn["guidance"] = "Check the intended access policy and retry with authorized credentials if required."
	default:
		conn["summary"] = stage + " failed for this caller."
		conn["guidance"] = "Check the endpoint and supported MCP versions."
		if r.Handshake != nil {
			conn["guidance"] = "Check the tools/list response and pagination."
		}
	}
	r.Assessments = object{"machineReadable": machine, "textOnly": text, "connection": conn,
		"clientNote": "Clients decide which servers to offer or use. A user or administrator may need to configure or approve the connection."}
}

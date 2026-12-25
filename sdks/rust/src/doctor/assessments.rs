//! Advisory views only use bounded, structured facts collected by the probe.
use super::{Report, advisory, json};

fn pointer(key: &str) -> &'static str {
    match key {
        "url" => "absolute URL",
        "path" => "relative path",
        "link" => "link target only",
        "none" => "no endpoint",
        "skip" => "not checked",
        _ => "unavailable",
    }
}
fn signal(key: &&str) -> &'static str {
    match *key {
        "head-metadata" => "HTML head",
        "http-header" => "HTTP Link",
        "ai-catalog" => "linked AI Catalog",
        _ => "linked server card",
    }
}

impl Report {
    pub(super) fn assess(
        &mut self,
        outcome: &str,
        signals: &[&str],
        html: &str,
        md: &str,
        llms: &str,
        expected: bool,
    ) {
        let reason = match outcome {
            "disabled" => Some("MCP checks disabled."),
            "incomplete" => Some("The homepage could not be read."),
            "no-endpoint" => Some("No MCP endpoint to verify."),
            _ => None,
        };
        let machine = if matches!(outcome, "disabled" | "incomplete") {
            json!({"signals":signals,"status":"skip","summary":reason})
        } else if signals.is_empty() {
            json!({"signals":[],"status":"warn","summary":"No explicit metadata or linked card identifies the MCP server.",
                "guidance":"Publish rel=\"mcp\" in the HTML head or HTTP Link header, or link an AI Catalog with a connection card."})
        } else {
            let labels = signals.iter().map(signal).collect::<Vec<_>>().join(", ");
            json!({"status":"pass","signals":signals,"summary":format!("MCP advertised via {labels}.")})
        };
        let text = if reason.is_some() {
            json!({"status":"skip","summary":reason,"html":"skip","markdown":"skip","llmsTxt":"skip"})
        } else {
            let visible = html == "url" || md == "url";
            let mut value = json!({"status":advisory(visible),"html":html,"markdown":md,"llmsTxt":llms,
                "summary":format!("HTML: {}, Markdown: {}, llms.txt: {}.",pointer(html),pointer(md),pointer(llms))});
            if !visible {
                let more = if md == "skip" {
                    " Use --front-door to check negotiated Markdown."
                } else {
                    ""
                };
                value["guidance"]=format!("Print the full MCP URL in homepage text or Markdown. Readers can discard link targets.{more}").into();
            }
            value
        };
        let listing = !self.handshake.is_null();
        let stage = if listing {
            "tools/list"
        } else {
            "The MCP handshake"
        };
        let mut conn = match outcome {
            "disabled" | "incomplete" | "no-endpoint" => json!({"status":"skip","summary":reason}),
            "off-origin" => {
                json!({"status":"skip","summary":"The advertised remote is outside the allowed origin.",
                "guidance":"Confirm the intended server origin before allowing cross-origin probes."})
            }
            "ready" => {
                let n = self.tools.listed.len();
                let noun = if n == 1 { "tool" } else { "tools" };
                let method = self.handshake["method"].as_str().unwrap_or_default();
                json!({"status":"pass","summary":format!("{method} and tools/list succeeded for this caller ({n} {noun}).")})
            }
            "no-tools" => json!({"status":if expected{"fail"}else{"skip"},
                "summary":"The server answered the handshake without declaring a tools capability. Doctor skipped tools/list."}),
            "unauthorized" | "forbidden" => {
                let code = if outcome == "unauthorized" { 401 } else { 403 };
                json!({"status":"fail","summary":format!("{stage} did not complete. The server returned HTTP {code}."),
                    "guidance":"Check the intended access policy and retry with authorized credentials if required."})
            }
            _ => json!({"status":"fail","summary":format!("{stage} failed for this caller."),
                "guidance":if listing{"Check the tools/list response and pagination."}else{"Check the endpoint and supported MCP versions."}}),
        };
        conn["outcome"] = outcome.into();
        self.assessments = json!({"machineReadable":machine,"textOnly":text,"connection":conn,
            "clientNote":"Clients decide which servers to offer or use. A user or administrator may need to configure or approve the connection."});
    }
}

use super::Report;
use std::fmt;

impl fmt::Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(
            f,
            "agentgate doctor {}",
            self.url.as_deref().unwrap_or("- local MCP over stdio")
        )?;
        if let Some(q) = self.assessments.get("searchQuality") {
            writeln!(f, "{}", super::format_search_quality(q))?;
        }
        if self.assessments.get("machineReadable").is_some() {
            writeln!(
                f,
                "origin {}\n\nMCP assessments (advisory)",
                self.origin.as_deref().unwrap_or_default()
            )?;
            for (id, title) in [
                ("machineReadable", "Machine-readable discovery"),
                ("textOnly", "Text-only discoverability"),
                ("connection", "Connection readiness"),
            ] {
                let a = &self.assessments[id];
                writeln!(
                    f,
                    "{:<5} {title} - {}",
                    a["status"].as_str().unwrap_or_default(),
                    a["summary"].as_str().unwrap_or_default()
                )?;
                if let Some(note) = a["guidance"].as_str() {
                    writeln!(f, "      {note}")?;
                }
            }
            writeln!(
                f,
                "{}\n",
                self.assessments["clientNote"].as_str().unwrap_or_default()
            )?;
        }
        writeln!(f, "Checks")?;
        for c in &self.checks {
            write!(f, "{:<5} {} - {}", c.status, c.id, c.title)?;
            if c.observed != c.status {
                write!(f, " - {}", c.observed)?;
            }
            writeln!(f)?;
            if let Some(hint) = c.remediation {
                writeln!(f, "      Expected {}\n      {hint}", c.expected)?;
            }
        }
        let listed = &self.tools.listed;
        if !listed.is_empty() {
            writeln!(
                f,
                "Tools  {}{}",
                listed[..listed.len().min(20)].join(", "),
                if listed.len() > 20 {
                    " ... (see --json)"
                } else {
                    ""
                }
            )?;
        }
        let plural = if self.tool_calls == 1 { "" } else { "s" };
        let status = if self.incomplete {
            "INCOMPLETE"
        } else if self.ok {
            "PASS"
        } else {
            "FAIL"
        };
        let count = |s: &str| self.summary.get(s).copied().unwrap_or_default();
        write!(
            f,
            "{status} - {} passed, {} warning(s), {} failed, {} skipped - {} business tool call{plural} - {} ms",
            count("pass"),
            count("warn"),
            count("fail"),
            count("skip"),
            self.tool_calls,
            self.duration_ms
        )
    }
}

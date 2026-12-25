//! Anonymous descriptive metadata and script-free guide renderers.
use super::*;
use discovery::esc;
use serde::Deserialize;
use std::fmt::Write as _;

#[derive(Clone, Deserialize)]
pub struct GuideLink {
    pub title: String,
    pub url: String,
    #[serde(default)]
    pub note: String,
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}
pub(crate) fn clean_metadata(s: &str, mut limit: usize) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if c.len_utf16() > limit {
            break;
        }
        limit -= c.len_utf16();
        out.push(if c.is_control()||matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{feff}'){' '}else{c})
    }
    one_line(&out)
}
fn md(s: &str, limit: usize) -> String {
    let text: Vec<_> = clean_metadata(s, limit).chars().collect();
    let mut out = String::new();
    let word = |i: usize| {
        text.get(i)
            .is_some_and(|ch| ch.is_ascii_alphanumeric() || *ch == '_')
    };
    for (i, &c) in text.iter().enumerate() {
        if "\\`*[]<>#|~&!".contains(c) || c == '_' && (!word(i + 1) || i == 0 || !word(i - 1)) {
            out.push('\\')
        }
        out.push(c)
    }
    out
}

impl AgentGateway {
    pub fn public_description(&self, extra: &[(String, String)]) -> Value {
        let o = &self.opts;
        let facts = o
            .guides
            .facts
            .iter()
            .chain(extra)
            .map(|(title, body)| json!({"title":one_line(title),"body":one_line(body)}))
            .collect::<Vec<_>>();
        let mut d = json!({"name":o.name,"description":o.description,"guides":{},"tools":[],"facts":facts,
            "canonicalUrl":format!("{}{}",o.url,if o.base_path.is_empty(){"/"}else{&o.base_path})});
        if self.enabled("mcp") {
            d["mcp"] = json!({"endpoint":self.absolute("/mcp"),"transport":"streamable-http"});
            for t in self.visible("tools", &Principal::guest("")) {
                let mut info = json!({"name":t["name"],"description":str_field(&t,"description"),"browser":true,"requiresApproval":t["requiresApproval"]==true});
                if let Some(title) = t.get("title").or_else(|| t["annotations"].get("title")) {
                    info["title"] = title.clone()
                }
                d["tools"].as_array_mut().unwrap().push(info);
            }
        }
        if self.enabled("a2a") {
            d["a2a"] = json!({"endpoint":self.absolute("/a2a")})
        }
        if self.enabled("aiCatalog") {
            d["catalog"] = json!(self.absolute(discovery::CATALOG))
        }
        for (enabled, k, path) in [
            (o.guides.agents, "agents", "/agents"),
            (o.guides.agents_markdown, "agentsMarkdown", "/agents.md"),
            (self.enabled("llmsTxt"), "llmsTxt", "/llms.txt"),
        ] {
            if enabled {
                d["guides"][k] = json!(self.absolute(path))
            }
        }
        d
    }

    pub fn agents_markdown(&self, llms: bool) -> String {
        if llms && !self.opts.guides.llms_txt {
            let links = [
                (
                    "mcp",
                    "MCP server",
                    "/mcp",
                    "tools for agents, Streamable HTTP",
                ),
                (
                    "mcp",
                    "WebMCP script",
                    "/webmcp.js",
                    "registers our tools with in-browser agents",
                ),
                ("a2a", "A2A agent", "/a2a", "delegate tasks to our agent"),
                (
                    "aiCatalog",
                    "AI Catalog",
                    "/.well-known/ai-catalog.json",
                    "machine-readable index of everything we expose",
                ),
            ]
            .into_iter()
            .filter(|(k, _, _, _)| self.enabled(k))
            .map(|(_, title, path, note)| GuideLink {
                title: title.into(),
                url: self.absolute(path),
                note: note.into(),
            })
            .collect::<Vec<_>>();
            return render_llms_txt(&self.opts.name, &self.opts.description, &links);
        }
        markdown(&self.public_description(&[]), llms)
    }
    pub fn agents_page(&self) -> String {
        render_agents_page(&self.public_description(&[]))
    }
}

fn guide_start(name: &str, description: &str) -> String {
    let mut body = format!("# {name}\n");
    if !description.is_empty() {
        let _ = writeln!(body, "\n> {description}");
    }
    body
}
pub fn render_llms_txt(name: &str, description: &str, links: &[GuideLink]) -> String {
    let mut body = guide_start(name, description);
    if !links.is_empty() {
        body.push_str("\n## Links\n\n");
        for l in links {
            let _ = write!(body, "- [{}]({})", l.title, l.url);
            if !l.note.is_empty() {
                let _ = write!(body, ": {}", l.note);
            }
            body.push('\n')
        }
    }
    body
}
fn notes(t: &Value, render: impl FnOnce(&str) -> String) -> String {
    let mut rows = vec![];
    let desc = str_field(t, "description");
    if !desc.is_empty() {
        rows.push(render(desc))
    }
    if t["browser"] == true {
        rows.push("browser agents".into())
    }
    if t["requiresApproval"] == true {
        rows.push("needs approval".into())
    }
    if rows.is_empty() {
        String::new()
    } else {
        format!(": {}", rows.join(" - "))
    }
}
fn links(d: &Value) -> [(&str, &str); 4] {
    [
        ("Agents page", str_field(&d["guides"], "agents")),
        (
            "Agents guide (Markdown)",
            str_field(&d["guides"], "agentsMarkdown"),
        ),
        ("llms.txt", str_field(&d["guides"], "llmsTxt")),
        ("AI Catalog", str_field(d, "catalog")),
    ]
}
fn rows<'a>(d: &'a Value, key: &str) -> &'a [Value] {
    d[key].as_array().map_or(&[], |v| v.as_slice())
}
fn markdown(d: &Value, llms: bool) -> String {
    let mut body = guide_start(str_field(d, "name"), str_field(d, "description"));
    if !llms {
        let _ = writeln!(body, "\nCanonical URL: {}", str_field(d, "canonicalUrl"));
    }
    let mcp = str_field(&d["mcp"], "endpoint");
    let mut connect = String::new();
    if !mcp.is_empty() {
        let _ = writeln!(
            connect,
            "- MCP server: {mcp} ({}, Streamable HTTP)",
            str_field(&d["mcp"], "transport")
        );
    }
    if let Some(a2a) = d["a2a"]["endpoint"].as_str() {
        let _ = writeln!(connect, "- A2A agent: {a2a}");
    }
    if let Some(url) = d["catalog"].as_str() {
        let _ = writeln!(connect, "- AI Catalog: {url}");
    }
    if !connect.is_empty() {
        body.push_str("\n## Connect\n\n");
        body.push_str(&connect);
        if !llms {
            body.push_str("\nAgents start at these endpoints; every tool is listed below.\n")
        }
    }
    body.push_str("\n## Tools\n\n");
    let tools = rows(d, "tools");
    if tools.is_empty() {
        body.push_str(if llms {
            "No tools are public.\n"
        } else {
            "No tools are public. Agents can still read this guide.\n"
        })
    }
    for t in tools {
        let name = md(str_field(t, "name"), 256);
        let title = str_field(t, "title");
        body.push_str("- ");
        if llms {
            let _ = write!(body, "[{name}]");
            if !mcp.is_empty() {
                let _ = write!(body, "({mcp})");
            }
            body.push_str(": ")
        }
        body.push_str(&name);
        if !title.is_empty() && title != str_field(t, "name") {
            let _ = write!(body, " ({})", md(title, 256));
        }
        let _ = writeln!(body, "{}", notes(t, |s| md(s, 2048)));
    }
    if !rows(d, "facts").is_empty() {
        body.push_str("\n## Host facts\n\n");
        for f in rows(d, "facts") {
            let _ = writeln!(
                body,
                "- **{}**: {}",
                str_field(f, "title"),
                str_field(f, "body")
            );
        }
    }
    let mut first = true;
    for (name, url) in links(d).into_iter().take(if llms { 2 } else { 4 }) {
        if url.is_empty() {
            continue;
        }
        if first {
            body.push_str(if llms {
                "\n## Guides\n\n"
            } else {
                "\n## Links\n\n"
            });
            first = false;
        }
        let _ = writeln!(body, "- [{name}]({url})");
    }
    body
}
pub fn render_agents_markdown(description: &Value) -> String {
    markdown(description, false)
}
pub fn render_llms_txt_guide(description: &Value) -> String {
    markdown(description, true)
}
pub fn render_agents_page(d: &Value) -> String {
    let mut connect = vec![];
    if let Some(url) = d["mcp"]["endpoint"].as_str() {
        connect.push(format!(
            "<p><strong>MCP server:</strong> <code>{}</code> (Streamable HTTP)</p>",
            esc(url)
        ))
    }
    if let Some(url) = d["a2a"]["endpoint"].as_str() {
        connect.push(format!(
            "<p><strong>A2A agent:</strong> <code>{}</code></p>",
            esc(url)
        ))
    }
    if let Some(url) = d["catalog"].as_str() {
        connect.push(format!(
            "<p><strong>AI Catalog:</strong> <a href=\"{0}\">{0}</a></p>",
            esc(url)
        ))
    }
    connect.push("<p>Agents connect to the endpoints above; the tools below are what an anonymous caller can already discover.</p>".into());
    let mut entries = vec![];
    for t in rows(d, "tools") {
        let title = str_field(t, "title");
        let mut label = esc(str_field(t, "name"));
        if !title.is_empty() && title != str_field(t, "name") {
            let _ = write!(label, " <span class=\"title\">({})</span>", esc(title));
        }
        entries.push(format!(
            "<li><code>{label}</code>{}</li>",
            notes(t, |s| esc(&one_line(s)))
        ));
    }
    let tools = if entries.is_empty() {
        "<p>No tools are public. Agents can still read this guide.</p>".into()
    } else {
        format!("<ul>\n{}\n</ul>", entries.join("\n"))
    };
    let items = rows(d, "facts")
        .iter()
        .map(|f| {
            format!(
                "<dt>{}</dt>\n<dd>{}</dd>",
                esc(str_field(f, "title")),
                esc(str_field(f, "body"))
            )
        })
        .collect::<Vec<_>>();
    let facts = if items.is_empty() {
        String::new()
    } else {
        format!("<dl>\n{}\n</dl>", items.join("\n"))
    };
    let section = |name: &str, body: &str| {
        if body.is_empty() {
            String::new()
        } else {
            format!("<section>\n<h2>{name}</h2>\n{body}\n</section>\n")
        }
    };
    let canonical = esc(str_field(d, "canonicalUrl"));
    let mut footer = links(d)
        .into_iter()
        .skip(1)
        .filter(|(_, url)| !url.is_empty())
        .map(|(title, url)| format!("<a href=\"{}\">{title}</a>", esc(url)))
        .collect::<Vec<_>>()
        .join(" · ");
    if footer.is_empty() {
        footer = canonical.clone()
    }
    let name = esc(str_field(d, "name"));
    let description = d["description"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(esc)
        .unwrap_or_else(|| format!("Agent guide for {name}."));
    let intro = if str_field(d, "description").is_empty() {
        String::new()
    } else {
        format!("<p>{description}</p>")
    };
    ["<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",&format!("<title>Agents · {name}</title>"),
        &format!("<meta name=\"description\" content=\"{description}\">"),&format!("<link rel=\"canonical\" href=\"{canonical}\">"),
        "<style>\nbody { font: 16px/1.55 system-ui, sans-serif; max-width: 46rem; margin: 3rem auto; padding: 0 1.25rem; color: #1b1b1f; }\nh1 { font-size: 2rem; margin-bottom: 0.25rem; }\nh2 { font-size: 1.15rem; margin-top: 2rem; border-bottom: 1px solid #ddd; padding-bottom: 0.25rem; }\ncode { background: #f3f3f5; padding: 0.1rem 0.3rem; border-radius: 4px; }\n.title { color: #555; }\nfooter { margin-top: 3rem; font-size: 0.9rem; color: #555; }\n</style>",
        "</head>","<body>","<main>",&format!("<h1>{name}</h1>"),&intro,
        "<p>This guide describes what the site exposes to AI agents.</p>",
        &section("Connect",&connect.join("\n")),&section("Tools",&tools),&section("Host facts",&facts),
        &format!("<footer>{footer}</footer>"),"</main>","</body>","</html>",""].join("\n")
}

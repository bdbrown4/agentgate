use super::*;

pub(super) const CATALOG: &str = "/.well-known/ai-catalog.json";
pub(super) const TOOLS: &str = "/.well-known/mcp-server-card.json";
const SERVER: &str = "/mcp/server-card";
const ALIAS: &str = "/.well-known/mcp/server-card.json";
const AGENT: &str = "/.well-known/agent-card.json";
const OLD: &str = "/.well-known/agent.json";
const CARD_TYPE: &str = "application/mcp-server-card+json";
const CATALOG_TYPE: &str = "application/ai-catalog+json";
const AGENT_TYPE: &str = "application/a2a-agent-card+json";

pub(super) fn reserved(path: &str) -> bool {
    matches!(
        path,
        CATALOG | TOOLS | SERVER | ALIAS | AGENT | OLD | "/a2a" | "/mcp" | "/webmcp.js" | "/health"
    )
}

pub(super) fn preference(raw: &str, typ: &str) -> (f64, bool) {
    let mut best = -1;
    let mut quality = 0.0;
    let type_group = format!("{}/*", typ.split('/').next().unwrap_or_default());
    let accept = if raw.is_empty() {
        "*/*".into()
    } else {
        raw.to_lowercase()
    };
    for part in accept.split(',') {
        let mut fields = part.split(';').map(str::trim);
        let name = fields.next().unwrap_or_default();
        let score = if name == typ {
            2
        } else if name == type_group {
            1
        } else if name == "*/*" {
            0
        } else {
            -1
        };
        if score <= best {
            continue;
        }
        best = score;
        quality = fields
            .find_map(|f| f.strip_prefix("q="))
            .unwrap_or("1")
            .parse::<f64>()
            .ok()
            .filter(|q| (0.0..=1.0).contains(q))
            .unwrap_or_default();
    }
    (quality, best == 2)
}
pub fn prefers_markdown(accept: &str) -> bool {
    preference(accept, "text/markdown").0 > preference(accept, "text/html").0
}
pub(super) fn vary(h: &mut HeaderMap, values: &str) {
    let mut seen = HashSet::new();
    let names = header(h, "vary")
        .split(',')
        .chain(values.split(','))
        .map(str::trim)
        .filter(|n| !n.is_empty() && seen.insert(n.to_ascii_lowercase()))
        .collect::<Vec<_>>()
        .join(", ");
    set(h, "vary", if seen.contains("*") { "*" } else { &names })
}
pub fn estimate_markdown_tokens(body: &str) -> usize {
    body.len().div_ceil(4)
}
pub fn markdown_page(body: String, tokens: bool) -> Response {
    let estimate = estimate_markdown_tokens(&body);
    let mut reply = text(200, "text/markdown", body);
    vary(reply.headers_mut(), "Accept");
    if tokens {
        set(
            reply.headers_mut(),
            "x-markdown-tokens",
            &estimate.to_string(),
        )
    }
    reply
}
pub(super) fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
fn md(s: &str) -> String {
    let mut out = String::new();
    for c in s.split_whitespace().collect::<Vec<_>>().join(" ").chars() {
        if "\\`*{}[]()<>#+!|~".contains(c) {
            out.push('\\')
        }
        if !c.is_control() {
            out.push(c)
        }
    }
    out
}
#[derive(Clone, Default)]
pub struct Page {
    pub absolute: bool,
    pub markdown_url: Option<String>,
    pub documentation_url: Option<String>,
}
pub struct DiscoveryLink {
    pub href: String,
    pub rel: &'static str,
    pub mime: &'static str,
}

impl AgentGateway {
    fn public_url(&self, href: &str) -> Option<String> {
        if href
            .chars()
            .any(|c| c.is_whitespace() || "<>\"\\".contains(c))
        {
            return None;
        }
        let address = Url::parse(&self.absolute("/")).ok()?.join(href).ok()?;
        (matches!(address.scheme(), "https" | "http")
            && address.host().is_some()
            && address.username().is_empty()
            && address.password().is_none())
        .then(|| address.to_string())
    }
    pub fn discovery_links(&self, page: &Page) -> Vec<DiscoveryLink> {
        let mut links = vec![];
        for (enabled, path, rel, mime) in [
            (
                self.enabled("llmsTxt"),
                "/llms.txt",
                "llms-txt",
                "text/markdown",
            ),
            (
                self.enabled("aiCatalog"),
                CATALOG,
                "ai-catalog",
                CATALOG_TYPE,
            ),
            (self.enabled("mcp"), "/mcp", "mcp", ""),
            (self.enabled("a2a"), "/a2a", "a2a", ""),
            (
                self.opts.guides.agents,
                "/agents",
                "service-doc",
                "text/html",
            ),
            (
                self.opts.guides.agents_markdown,
                "/agents.md",
                "service-doc",
                "text/markdown",
            ),
        ] {
            if enabled {
                links.push(DiscoveryLink {
                    href: if page.absolute {
                        self.absolute(path)
                    } else {
                        self.path(path)
                    },
                    rel,
                    mime,
                })
            }
        }
        for (path, rel, mime) in [
            (&page.markdown_url, "alternate", "text/markdown"),
            (&page.documentation_url, "service-doc", "text/html"),
        ] {
            if let Some(href) = path.as_deref().and_then(|s| self.public_url(s)) {
                links.push(DiscoveryLink { href, rel, mime })
            }
        }
        links
    }
    pub fn head_tags(&self, page: &Page) -> String {
        self.discovery_links(page)
            .into_iter()
            .map(|l| {
                let ty = if l.mime.is_empty() {
                    String::new()
                } else {
                    format!(" type=\"{}\"", l.mime)
                };
                format!("<link rel=\"{}\" href=\"{}\"{}>", l.rel, esc(&l.href), ty)
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
    pub fn link_header(&self, page: &Page) -> String {
        self.discovery_links(page)
            .into_iter()
            .map(|l| {
                let ty = if l.mime.is_empty() {
                    String::new()
                } else {
                    format!("; type=\"{}\"", l.mime)
                };
                format!("<{}>; rel=\"{}\"{}", l.href, l.rel, ty)
            })
            .collect::<Vec<_>>()
            .join(", ")
    }
    pub fn robots_txt(&self) -> String {
        format!("# Agent discovery\nAgentmap: {}\n", self.absolute(CATALOG))
    }
    pub fn catalog(&self) -> Value {
        let host = self.origin.host_str().unwrap_or_default();
        let mut items = Vec::new();
        let endpoint = self
            .opts
            .server_card_url
            .as_deref()
            .and_then(|s| self.public_url(s))
            .unwrap_or_else(|| self.absolute(SERVER));
        for (key, suffix, label, desc, typ, target) in [
            (
                "mcp",
                "mcp",
                format!("{} MCP server", self.opts.name),
                "Model Context Protocol server (Streamable HTTP) exposing this site's tools.",
                CARD_TYPE,
                endpoint,
            ),
            (
                "a2a",
                "a2a",
                format!("{} A2A agent", self.opts.name),
                "Agent-to-Agent endpoint for delegated tasks.",
                AGENT_TYPE,
                self.absolute(AGENT),
            ),
            (
                "llmsTxt",
                "llms-txt",
                "llms.txt".into(),
                "Markdown map of this site for language models.",
                "text/markdown",
                self.absolute("/llms.txt"),
            ),
        ] {
            if self.enabled(key) {
                items.push(json!({"identifier":format!("urn:air:{host}:gateway:{suffix}"),"displayName":label,"description":desc,"type":typ,"url":target}))
            }
        }
        items.extend_from_slice(&self.opts.catalog_entries);
        json!({"specVersion":self.opts.catalog_version,"entries":items,"host":{"displayName":self.opts.name,"identifier":host}})
    }
    fn base_card(&self) -> Value {
        let desc = if self.opts.description.is_empty() {
            format!("MCP server for {}.", self.opts.name)
        } else {
            self.opts.description.clone()
        };
        json!({"name":self.opts.server_name,"version":self.opts.version,"description":desc,"protocolVersion":CURRENT,
 "supportedProtocolVersions":self.versions,"transport":{"type":"streamable-http","url":self.absolute("/mcp")},"capabilities":self.capabilities()})
    }
    pub fn tool_card(&self, caller: &Principal) -> Value {
        let mut card = self.base_card();
        for kind in ["tools", "resources", "prompts"] {
            let items = self.visible(kind, caller);
            if items.is_empty() {
                card["capabilities"].as_object_mut().unwrap().remove(kind);
            }
            card[kind] = Value::Array(items)
        }
        card
    }
    pub fn connection_card(&self) -> Value {
        let mut card = self.base_card();
        let name = &self.opts.server_name;
        if name.len() > 200
            || !regex::Regex::new(r"^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$")
                .unwrap()
                .is_match(name)
        {
            let host = self
                .origin
                .host_str()
                .unwrap_or_default()
                .rsplit('.')
                .collect::<Vec<_>>()
                .join(".");
            let slug = regex::Regex::new(r"[^a-z0-9._-]+")
                .unwrap()
                .replace_all(&name.to_ascii_lowercase(), "-")
                .trim_matches('-')
                .to_owned();
            card["name"] =
                format!("{host}/{}", if slug.is_empty() { "server" } else { &slug }).into();
        }
        card["description"] = str_field(&card, "description")
            .trim()
            .chars()
            .take(100)
            .collect::<String>()
            .trim()
            .into();
        card["$schema"] =
            "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json".into();
        card["remotes"] = json!([{"type":"streamable-http","url":self.absolute("/mcp"),"supportedProtocolVersions":self.versions}]);
        card
    }
    pub fn web_mcp_script(&self) -> String {
        let mut items = vec![];
        for tool in self.visible("tools", &Principal::guest("")) {
            let description = ["description", "title", "name"]
                .iter()
                .map(|k| str_field(&tool, k))
                .find(|v| !v.is_empty())
                .unwrap_or_default();
            let mut descriptor = json!({"name":tool["name"],"description":description,"inputSchema":tool["inputSchema"]});
            if !tool["title"].is_null() {
                descriptor["title"] = tool["title"].clone()
            }
            if self.opts.web_mcp["result"] == "structured" && !tool["outputSchema"].is_null() {
                descriptor["outputSchema"] = tool["outputSchema"].clone()
            }
            if let Some(hint) = tool["annotations"]["readOnlyHint"].as_bool() {
                descriptor["annotations"] = json!({"readOnlyHint":hint})
            }
            items.push(descriptor)
        }
        let mut transport = json!({});
        for key in ["credentials", "result"] {
            if let Some(value) = self.opts.web_mcp.get(key) {
                transport[key] = value.clone()
            }
        }
        let data = json!([self.path("/mcp"), items, transport])
            .to_string()
            .replace('<', "\\u003c")
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029");
        include_str!("webmcp.js").replacen("__AGENTGATE_PUBLIC_CONFIG__", &data, 1)
    }
    pub fn agents_markdown(&self, llms: bool) -> String {
        let mut body = format!(
            "# {}\n\n> {}\n\n## Connect\n\n",
            md(&self.opts.name),
            md(&self.opts.description)
        );
        for link in self.discovery_links(&Page {
            absolute: true,
            ..Default::default()
        }) {
            body.push_str(&format!("- [{}]({})\n", link.rel, link.href))
        }
        let rich = !llms || self.opts.guides.llms_txt;
        if rich && self.enabled("mcp") {
            body.push_str("\n## Tools\n\n");
            for item in self.visible("tools", &Principal::guest("")) {
                body.push_str(&format!(
                    "- {}: {}\n",
                    md(str_field(&item, "name")),
                    md(str_field(&item, "description"))
                ))
            }
        }
        if rich && !self.opts.guides.facts.is_empty() {
            body.push_str("\n## Host facts\n\n");
            for (k, v) in &self.opts.guides.facts {
                body.push_str(&format!("- **{}**: {}\n", md(k), md(v)))
            }
        }
        body
    }
    pub fn agents_page(&self) -> String {
        let page = Page {
            absolute: true,
            ..Default::default()
        };
        let mut body = format!(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">{}<title>{} for agents</title></head><body><main><h1>{}</h1><p>{}</p><h2>Connect</h2><ul>",
            self.head_tags(&page),
            esc(&self.opts.name),
            esc(&self.opts.name),
            esc(&self.opts.description)
        );
        for l in self.discovery_links(&page) {
            body.push_str(&format!(
                "<li><a href=\"{}\">{}</a></li>",
                esc(&l.href),
                l.rel
            ))
        }
        body.push_str("</ul><h2>Tools</h2><ul>");
        if self.enabled("mcp") {
            for t in self.visible("tools", &Principal::guest("")) {
                body.push_str(&format!(
                    "<li><code>{}</code> {}</li>",
                    esc(str_field(&t, "name")),
                    esc(str_field(&t, "description"))
                ))
            }
        }
        body.push_str("</ul>");
        for (k, v) in &self.opts.guides.facts {
            body.push_str(&format!("<h2>{}</h2><p>{}</p>", esc(k), esc(v)))
        }
        body + "</main></body></html>"
    }
    pub(super) fn document(
        &self,
        path: &str,
        req: &HttpRequest,
        p: &Principal,
    ) -> Option<Response> {
        let accept = header(&req.headers, "accept");
        let guides = &self.opts.guides;
        Some(match path {
            CATALOG if self.enabled("aiCatalog") => {
                text(200, CATALOG_TYPE, self.catalog().to_string())
            }
            SERVER | ALIAS if self.enabled("mcp") && self.enabled("aiCatalog") => {
                let mut r = text(200, CARD_TYPE, self.connection_card().to_string());
                set(r.headers_mut(), "cache-control", "public, max-age=300");
                r
            }
            TOOLS if self.enabled("mcp") && self.enabled("aiCatalog") => {
                let mut r = text(200, CARD_TYPE, self.tool_card(p).to_string());
                set(r.headers_mut(), "cache-control", "private, no-store");
                vary(r.headers_mut(), "Authorization, X-API-Key");
                r
            }
            "/a2a" if self.enabled("a2a") => {
                let mut r = json_response(
                    405,
                    json!({"error":"method_not_allowed","agentCard":self.absolute(AGENT)}),
                );
                set(r.headers_mut(), "allow", "POST, OPTIONS");
                r
            }
            AGENT | OLD if self.enabled("a2a") => {
                let (q, explicit) = preference(accept, "application/json");
                let typ = if path == OLD
                    || explicit && q > 0.0 && q >= preference(accept, AGENT_TYPE).0
                {
                    "application/json"
                } else {
                    AGENT_TYPE
                };
                let mut r = text(
                    200,
                    typ,
                    self.agent_card(path == AGENT && a2a::modern(req))
                        .to_string(),
                );
                vary(r.headers_mut(), "Accept, A2A-Version");
                r
            }
            "/webmcp.js" if self.enabled("mcp") => {
                text(200, "text/javascript", self.web_mcp_script())
            }
            "/agents" if guides.agents => {
                if prefers_markdown(accept) {
                    markdown_page(self.agents_markdown(false), guides.tokens)
                } else {
                    let mut r = text(200, "text/html", self.agents_page());
                    vary(r.headers_mut(), "Accept");
                    r
                }
            }
            "/llms.txt" if self.enabled("llmsTxt") => {
                markdown_page(self.agents_markdown(true), guides.tokens)
            }
            "/agents.md" if guides.agents_markdown => {
                markdown_page(self.agents_markdown(false), guides.tokens)
            }
            _ => return None,
        })
    }
}

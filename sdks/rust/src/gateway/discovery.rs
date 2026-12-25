use super::*;

pub(super) const CATALOG: &str = "/.well-known/ai-catalog.json";
pub(super) const TOOLS: &str = "/.well-known/mcp-server-card.json";
const SERVER: &str = "/mcp/server-card";
const ALIAS: &str = "/.well-known/mcp/server-card.json";
const AGENT: &str = "/.well-known/agent-card.json";
const OLD: &str = "/.well-known/agent.json";
pub const CARD_TYPE: &str = "application/mcp-server-card+json";
pub const CATALOG_TYPE: &str = "application/ai-catalog+json";
pub const AGENT_TYPE: &str = "application/a2a-agent-card+json";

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
    static Q: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(?:0(?:\.[0-9]{0,3})?|\.[0-9]{1,3}|1(?:\.0{0,3})?)$").unwrap()
    });
    for part in links::split(&accept, b',', false) {
        let mut fields = links::split(part, b';', false).into_iter().map(str::trim);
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
        if score < 0 || score < best {
            continue;
        }
        best = score;
        let q = fields
            .filter_map(|f| f.split_once('='))
            .find_map(|(k, v)| (k.trim() == "q").then(|| v.trim()))
            .unwrap_or("1");
        quality = if Q.is_match(q) {
            q.parse().unwrap_or_default()
        } else {
            0.0
        };
    }
    (quality, best == 2)
}
pub fn prefers_markdown(accept: &str) -> bool {
    preference(accept, "text/markdown").0 > preference(accept, "text/html").0
}
pub(super) fn vary(h: &mut HeaderMap, values: &str) {
    let names = merge_vary(&[&links::values(h, "vary"), values]);
    if !names.is_empty() {
        set(h, "vary", &names);
    }
}
pub fn estimate_markdown_tokens(body: &str) -> usize {
    body.len().div_ceil(4)
}
pub fn markdown_page(body: String, tokens: bool) -> Response {
    let mut reply = markdown_document(
        body,
        &Guides {
            tokens,
            ..Default::default()
        },
    );
    vary(reply.headers_mut(), "Accept");
    reply
}
fn markdown_document(body: String, options: &Guides) -> Response {
    let estimate = match &options.count_tokens {
        Some(count) => {
            let n = count(&body);
            if !(0..=9_007_199_254_740_991).contains(&n) {
                return json_response(500, json!({"error":"internal_error"}));
            }
            Some(n as u64)
        }
        None => options
            .tokens
            .then(|| estimate_markdown_tokens(&body) as u64),
    };
    let mut reply = text(200, "text/markdown", body);
    if let Some(estimate) = estimate {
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
/// Standalone ES module exporting loadWebMcp and webMcpManager for the browser.
/// Serve it as text/javascript.
pub fn web_mcp_loader() -> &'static str {
    include_str!("webmcp.mjs")
}

impl AgentGateway {
    pub(super) fn public_url(&self, href: &str) -> Option<String> {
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
    pub fn robots_txt(&self) -> String {
        format!("# Agent discovery\nAgentmap: {}\n", self.absolute(CATALOG))
    }
    /// The public MCP connection card URL advertised in the AI catalog.
    pub fn mcp_server_card_url(&self) -> String {
        self.opts
            .server_card_url
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(|s| self.public_url(s))
            .unwrap_or_else(|| self.absolute(SERVER))
    }
    pub fn catalog(&self) -> Value {
        let host = self.origin.host_str().unwrap_or_default();
        let mut items = Vec::new();
        let endpoint = self.mcp_server_card_url();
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
        let name = if self.opts.server_name.is_empty() {
            &self.opts.name
        } else {
            &self.opts.server_name
        };
        json!({"name":name,"version":self.opts.version,"description":desc,"protocolVersion":CURRENT,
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
        let name = str_field(&card, "name");
        if self.opts.server_name.is_empty()
            || name.len() > 200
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
                .replace_all(&name.to_lowercase(), "-")
                .trim_matches(['-', '.'])
                .chars()
                .take(60)
                .collect::<String>();
            card["name"] = format!("{host}/{}", if slug.is_empty() { "mcp" } else { &slug }).into();
        }
        let description = str_field(&card, "description")
            .trim()
            .chars()
            .take(100)
            .collect::<String>();
        card["description"] = if description.is_empty() {
            "MCP server."
        } else {
            description.trim()
        }
        .into();
        card["$schema"] = SERVER_CARD_SCHEMA_URL.into();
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
    pub(super) fn render_document(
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
                if path == AGENT {
                    vary(r.headers_mut(), "Accept, A2A-Version");
                }
                r
            }
            "/webmcp.js" if self.enabled("mcp") => {
                text(200, "text/javascript", self.web_mcp_script())
            }
            "/agents" if guides.agents => {
                if prefers_markdown(accept) {
                    let mut r = markdown_document(self.agents_markdown(false), guides);
                    vary(r.headers_mut(), "Accept");
                    r
                } else {
                    let mut r = text(200, "text/html", self.agents_page());
                    vary(r.headers_mut(), "Accept");
                    r
                }
            }
            "/llms.txt" if self.enabled("llmsTxt") => {
                markdown_document(self.agents_markdown(true), guides)
            }
            "/agents.md" if guides.agents_markdown => {
                markdown_document(self.agents_markdown(false), guides)
            }
            _ => return None,
        })
    }
}

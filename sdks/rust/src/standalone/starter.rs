//! The optional portable starter describes a read-only catalog, echo or no tool at all.
use super::*;
use std::{fs::OpenOptions, io::Write, net::SocketAddr};

/// An intro project from a data-only file. It cannot load plugins, scripts or upstreams.
pub struct PortableStarter {
    opts: Options,
    tool: Option<&'static str>,
    catalog: Vec<Value>,
    scoped: bool,
}
impl PortableStarter {
    /// Validate and create a starter file without overwriting an existing file.
    pub fn write(path: &Path, doc: &Value) -> GatewayResult<()> {
        Self::decode(doc, Some("offline".into()))?;
        let data = serde_json::to_vec_pretty(doc).map_err(|_| invalid())?;
        check(data.len() < LIMIT)?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(path).map_err(|_| invalid())?;
        file.write_all(&data)
            .and_then(|()| file.write_all(b"\n"))
            .map_err(|_| invalid())
    }
    /// Load a starter from a regular file. Only the host may supply an API key.
    pub fn load(path: &Path, key: Option<String>) -> GatewayResult<Self> {
        Self::decode(&read(path)?, key)
    }
    fn decode(cfg: &Value, key: Option<String>) -> GatewayResult<Self> {
        object(cfg, "version site auth starterTool a2aSkill catalog")?;
        number(cfg, "version", 1, 0)?;
        let site = &cfg["site"];
        object(site, "name url description")?;
        let name = text(&site["name"], 128, "")?;
        let url = address(&site["url"], true)?;
        let mut opts = Options::site(name, url.origin().ascii_serialization());
        if site["description"] != "" {
            opts.description = optional(site, "description", 1024)?;
        }
        let scoped = cfg["auth"] == "required";
        check(scoped || cfg["auth"] == "public" || cfg["auth"] == "if-set")?;
        let tool = match cfg["starterTool"].as_str() {
            Some("catalog") => Some("search_products"),
            Some("echo") => Some("echo"),
            Some("none") => None,
            _ => return Err(invalid()),
        };
        if cfg["auth"] != "public" && (scoped || key.as_ref().is_some_and(|s| !s.is_empty())) {
            let key = key.filter(|s| !s.trim().is_empty()).ok_or_else(invalid)?;
            opts.required = true;
            opts.keys.push(ApiKey {
                key,
                name: Some("default".into()),
                scopes: if scoped {
                    vec!["starter:read".into()]
                } else {
                    vec![]
                },
            });
        }
        let skill = cfg["a2aSkill"].as_bool().ok_or_else(invalid)?;
        if skill {
            let desc = if opts.description.is_empty() {
                "Answer questions about the site."
            } else {
                &opts.description
            };
            opts.a2a
                .skills
                .push(json!({"id":"main","name":name,"description":desc}));
        }
        opts.a2a.on_message = Some(handler(|_, _| async move {
            Ok(
                json!({"kind":"message","role":"agent","messageId":uuid::Uuid::new_v4().to_string(),
                "parts":[{"kind":"text","text":"Thanks for the message."}]}),
            )
        }));
        opts.guides = Guides {
            agents: true,
            agents_markdown: true,
            llms_txt: true,
            tokens: true,
            ..Default::default()
        };
        opts.web_mcp = json!({"credentials":"omit"});
        check(cfg.get("catalog").is_some())?;
        let catalog = array(cfg, "catalog")?;
        let mut ids = HashSet::new();
        for row in catalog {
            object(row, "id name price")?;
            check(ids.insert(text(&row["id"], 128, "")?))?;
            text(&row["name"], 128, "")?;
            let price = row["price"].as_f64().ok_or_else(invalid)?;
            check(price.fract() == 0.0 && (0.0..=1_000_000_000.0).contains(&price))?;
        }
        Ok(Self {
            opts,
            tool,
            catalog: catalog.to_vec(),
            scoped,
        })
    }
    /// Whether anonymous simulation must be refused.
    pub fn protected(&self) -> bool {
        self.opts.required
    }

    /// A credential-free setup summary and any remaining configuration problems.
    pub fn report(&self) -> (String, Vec<&'static str>) {
        let o = &self.opts;
        let auth = if o.required {
            "1 API key(s): default"
        } else {
            "no identity source"
        };
        let policy = if self.scoped {
            "scopes: starter:read"
        } else {
            "public"
        };
        let tools = self
            .tool
            .map_or_else(|| "none".into(), |s| format!("{s} ({policy})"));
        let summary = format!(
            "site        {} ({})\ninterfaces  mcp, a2a, llms.txt, ai-catalog\nauth        {auth}\naccess      explicit tool policies\ntools       {tools}",
            o.name, o.url
        );
        let mut issues = Vec::new();
        if o.name == "My Company" {
            issues.push("Replace the placeholder site.name");
        }
        if matches!(
            o.url.as_str(),
            "https://example.com" | "https://www.example.com"
        ) {
            issues.push("Replace the placeholder site.url");
        }
        if self.tool.is_none() {
            issues.push("no MCP tools are registered");
        }
        (summary, issues)
    }

    /// Register native handlers on the specified local endpoint or the configured public site.
    pub fn gateway(mut self, listener: Option<SocketAddr>) -> GatewayResult<AgentGateway> {
        if let Some(endpoint) = listener {
            local_listener(&mut self.opts, endpoint);
        }
        let mut g = AgentGateway::new(self.opts)?;
        if let Some(name) = self.tool {
            let search = name == "search_products";
            let (field, description) = if search {
                ("query", "Search the product catalog (read-only).")
            } else {
                ("text", "Return the text it was given.")
            };
            let mut spec = json!({"name":name,"description":description,"inputSchema":{
                "type":"object","required":[field],"properties":{(field):{"type":"string"}}}});
            if self.scoped {
                spec["scopes"] = json!(["starter:read"]);
            } else {
                spec["public"] = true.into();
            }
            let items = Arc::new(self.catalog);
            g.tool(spec, move |args, _| {
                let items = items.clone();
                async move {
                    let value = args[field].as_str().ok_or_else(invalid)?;
                    let output = if search {
                        let query = value.to_lowercase();
                        let mut hits = Vec::new();
                        for row in &*items {
                            let title = row["name"].as_str().ok_or_else(invalid)?;
                            if title.to_lowercase().contains(&query) {
                                hits.push(format!(
                                    "{}: {title} - ${:.0}",
                                    row["id"].as_str().ok_or_else(invalid)?,
                                    row["price"].as_f64().ok_or_else(invalid)?
                                ));
                            }
                        }
                        if hits.is_empty() {
                            "No products match.".into()
                        } else {
                            hits.join("\n")
                        }
                    } else {
                        value.to_owned()
                    };
                    Ok(json!({"content":[{"type":"text","text":output}]}))
                }
            })?;
        }
        add_home(&mut g, true, true)?;
        Ok(g)
    }
}

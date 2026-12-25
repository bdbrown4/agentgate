use super::*;

/// A legacy session belongs to just one discovery or tool call. A best-effort
/// close in Drop also covers timeouts and callers that abandon the request.
struct Connection {
    peer: Arc<Peer>,
    headers: HeaderMap,
    deadline: Option<Instant>,
}
impl Drop for Connection {
    fn drop(&mut self) {
        if self.headers.contains_key("mcp-session-id")
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let peer = self.peer.clone();
            let headers = self.headers.clone();
            handle.spawn(async move {
                let _ = peer.exchange("close", Value::Null, &headers, None).await;
            });
        }
    }
}
impl Connection {
    async fn open(
        peer: Arc<Peer>,
        startup: bool,
        deadline: Option<Instant>,
    ) -> GatewayResult<Self> {
        let mut c = Self {
            peer,
            headers: HeaderMap::new(),
            deadline,
        };
        if c.peer.version != CURRENT {
            let (init, h) = c
                .peer
                .exchange(
                    "initialize",
                    json!({"protocolVersion":"2025-11-25","capabilities":{},
 "clientInfo":{"name":"agentgate","version":env!("CARGO_PKG_VERSION")}}),
                    &c.headers,
                    deadline,
                )
                .await?;
            if let Some(sid) = h.get("mcp-session-id") {
                c.headers.insert("mcp-session-id", sid.clone());
            }
            let version = str_field(&init, "protocolVersion");
            check(VERSIONS[1..].contains(&version))?;
            if startup {
                c.peer
                    .version_seen(version, str_field(&init["serverInfo"], "version"), true)
            }
            set(&mut c.headers, "mcp-protocol-version", version);
            c.peer
                .exchange("notifications/initialized", json!({}), &c.headers, deadline)
                .await?;
        }
        Ok(c)
    }
    async fn rpc(&self, method: &str, mut args: Value) -> GatewayResult {
        let mut h = self.headers.clone();
        if self.peer.version == CURRENT {
            set(&mut h, "mcp-protocol-version", CURRENT);
            set(&mut h, "mcp-method", method);
            if method == "tools/call" {
                h.insert("mcp-name", params::encoded(str_field(&args, "name"))?);
            }
            args["_meta"] = json!({"io.modelcontextprotocol/protocolVersion":CURRENT,"io.modelcontextprotocol/clientCapabilities":{}});
        }
        Ok(self.peer.exchange(method, args, &h, self.deadline).await?.0)
    }
    async fn discover(&self) -> GatewayResult<HashMap<String, Value>> {
        if self.peer.version == CURRENT {
            let d = self.rpc("server/discover", json!({})).await?;
            check(
                d["supportedVersions"]
                    .as_array()
                    .is_some_and(|vs| vs.iter().any(|v| v == CURRENT)),
            )?;
            let info = d["_meta"]
                .get("io.modelcontextprotocol/serverInfo")
                .unwrap_or(&d["serverInfo"]);
            self.peer
                .version_seen(CURRENT, str_field(info, "version"), false)
        }
        let mut selected = HashMap::new();
        let mut query = json!({});
        let mut cursors = HashSet::new();
        for _ in 0..20 {
            let page = self.rpc("tools/list", query).await?;
            for item in page["tools"].as_array().ok_or_else(invalid)? {
                let name = item["name"].as_str().ok_or_else(invalid)?;
                if self.peer.source.config["tools"].get(name).is_none() {
                    continue;
                }
                check(
                    selected
                        .insert(name.to_string(), descriptor(item)?)
                        .is_none(),
                )?;
            }
            let Some(next) = page.get("nextCursor") else {
                return Ok(selected);
            };
            let cursor = next
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?;
            check(cursors.insert(cursor.to_owned()))?;
            query = json!({"cursor":cursor});
        }
        Err(invalid())
    }
}
fn descriptor(raw: &Value) -> GatewayResult {
    let mut out = json!({});
    for key in ["inputSchema", "outputSchema"] {
        if key == "outputSchema" && raw.get(key).is_none() {
            continue;
        }
        check(raw[key]["type"] == "object" && raw[key].get("~standard").is_none())?;
        out[key] = if key == "outputSchema" {
            let mut tmp = json!({"inputSchema":{"type":"object"},"outputSchema":raw[key]});
            if schema::compact(&mut tmp)?.is_some() {
                tmp["outputSchema"]["anyOf"][0].take()
            } else {
                tmp["outputSchema"].take()
            }
        } else {
            raw[key].clone()
        };
    }
    for (key, limit) in [("title", 256), ("description", 2048)] {
        if let Some(s) = raw[key].as_str() {
            out[key] = clean_metadata(s, limit).into()
        }
    }
    if let Some(hints) = raw.get("annotations") {
        check(
            hints
                .as_object()
                .is_some_and(|h| h.iter().all(|(k, v)| !hint(k) || v.is_boolean())),
        )?;
    }
    Ok(out)
}
async fn invoke(
    peer: Arc<Peer>,
    key: String,
    args: Value,
    call: Call,
    bindings: Arc<params::Bindings>,
) -> GatewayResult {
    let fields = bindings.headers(&args)?;
    let mut c = Connection::open(peer, false, call.deadline).await?;
    c.headers.extend(fields);
    let result = c
        .rpc("tools/call", json!({"name":key,"arguments":args}))
        .await?;
    check(
        result.get("error").is_none()
            && result.get("isError").is_none_or(|e| e == false)
            && result.get("resultType").is_none_or(|t| t == "complete")
            && result.get("structuredContent").is_none_or(Value::is_object)
            && result["content"]
                .as_array()
                .is_some_and(|parts| parts.iter().all(|p| p["type"].is_string())),
    )?;
    let mut out = json!({"content":result["content"]});
    if let Some(data) = result.get("structuredContent") {
        out["structuredContent"] = data.clone()
    }
    Ok(out)
}

impl Peer {
    pub(super) async fn tools(self: &Arc<Self>) -> GatewayResult<Vec<ImportedTool>> {
        let limit = if self.source.config.get("timeoutMs").is_some() {
            self.limit
        } else {
            Duration::from_secs(30)
        };
        let mut selected = tokio::time::timeout(limit, async {
            Connection::open(self.clone(), true, Some(Instant::now() + limit))
                .await?
                .discover()
                .await
        })
        .await
        .map_err(|_| invalid())??;
        let mut result = vec![];
        for (key, policy) in self.source.config["tools"]
            .as_object()
            .ok_or_else(invalid)?
        {
            let mut desc = selected.remove(key).ok_or_else(invalid)?;
            desc["name"] = format!("{}__{key}", self.namespace).into();
            for field in ["public", "scopes", "requiresApproval", "annotations"] {
                if let Some(v) = policy.get(field)
                    && v != false
                {
                    desc[field] = v.clone()
                }
            }
            if let Some(ms) = self.source.config.get("timeoutMs") {
                desc["timeoutMs"] = ms.clone()
            }
            let bindings = Arc::new(if self.version == CURRENT {
                params::Bindings::load(&desc["inputSchema"])?
            } else {
                params::Bindings::default()
            });
            let peer = self.clone();
            let name = key.clone();
            let handle = handler(move |args, call| {
                let execute = invoke(peer.clone(), name.clone(), args, call, bindings.clone());
                async move {
                    Ok(execute.await.unwrap_or_else(|_|json!({"isError":true,"content":[{"type":"text","text":"The upstream MCP tool could not complete the request."}]})))
                }
            });
            result.push(ImportedTool {
                descriptor: desc,
                handler: handle,
            });
        }
        self.contracts(result.iter().map(|t| &t.descriptor));
        Ok(result)
    }
}

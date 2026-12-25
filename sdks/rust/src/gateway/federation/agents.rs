use super::super::a2a::{DELEGATED_TASK_PREFIX as TASK, read_message, to_modern};
use super::*;

const SELECTOR: &str = "agentgate.skill";
const CONTEXT: &str = "agf-context-";

fn missing() -> GatewayError {
    GatewayError::public(-32001, "Task or context not found.")
}
fn failed() -> GatewayError {
    GatewayError::public(-32603, "The remote agent could not complete this request.")
}

impl Peer {
    async fn agent_exchange(&self, method: &str, params: Value) -> GatewayResult {
        let mut h = HeaderMap::new();
        set(&mut h, "a2a-version", &self.version);
        Ok(self.exchange(method, params, &h, None).await?.0)
    }
    pub(super) async fn skills(&self) -> GatewayResult<Vec<Value>> {
        let card = self.agent_exchange("card", Value::Null).await?;
        let available = card["skills"].as_array().ok_or_else(invalid)?;
        let mut items = vec![];
        for key in self.source.config["skills"]
            .as_array()
            .ok_or_else(invalid)?
        {
            let mut matches = available.iter().filter(|item| &item["id"] == key);
            let item = matches.next().ok_or_else(invalid)?;
            check(matches.next().is_none())?;
            let id = format!("{}__{}", self.namespace, key.as_str().ok_or_else(invalid)?);
            let name = clean_metadata(item["name"].as_str().ok_or_else(invalid)?, 256);
            let description =
                clean_metadata(item["description"].as_str().ok_or_else(invalid)?, 2048);
            let tags = item["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .take(32)
                .filter_map(Value::as_str)
                .map(|s| clean_metadata(s, 128))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>();
            items.push(json!({"id":id,"name":if name.is_empty(){&id}else{&name},"tags":tags,
 "description":format!("Set message.metadata[\"agentgate.skill\"] to {}. {description}",json!(id))}));
        }
        let advert = card["supportedInterfaces"].as_array().is_some_and(|items| {
            items.iter().any(|v| {
                v["protocolBinding"] == "JSONRPC"
                    && v["url"] == self.source.config["url"]
                    && v["protocolVersion"] == self.version
            })
        });
        self.version_seen(
            if advert {
                &self.version
            } else {
                str_field(&card, "protocolVersion")
            },
            str_field(&card, "version"),
            false,
        );
        self.contracts(items.iter());
        Ok(items)
    }
}

struct Agents {
    local: AgentOptions,
    routes: HashMap<String, Arc<Peer>>,
    store: SharedStore,
}
pub(super) fn install(
    options: &mut AgentOptions,
    routes: HashMap<String, Arc<Peer>>,
    store: SharedStore,
) {
    let agents = Arc::new(Agents {
        local: options.clone(),
        routes,
        store,
    });
    let task = |cancel| {
        let agents = agents.clone();
        handler(move |params, call| agents.clone().task(params, call, cancel))
    };
    options.on_get_task = Some(task(false));
    options.on_cancel_task = Some(task(true));
    options.on_message = Some(handler(move |message, call| {
        agents.clone().message(message, call)
    }));
}
fn key(c: &Call, id: &str) -> String {
    format!("federation:a2a:{}:{id}", c.gateway.absolute("/a2a"))
}
fn owner(c: &Call) -> Value {
    if c.principal.anonymous {
        Value::Null
    } else {
        json!(c.principal.id)
    }
}
fn reply(v: &Value, modern: bool, tid: &str, cid: &str) -> GatewayResult {
    check(v.is_object())?;
    let d = if modern {
        read_message(v.clone())
    } else {
        v.clone()
    };
    check(
        matches!(str_field(&d, "role"), "user" | "agent")
            && d["parts"]
                .as_array()
                .is_some_and(|p| !p.is_empty() && p.iter().all(|v| v["kind"].is_string()))
            && (d["messageId"].is_null() || d["messageId"].is_string()),
    )?;
    let mut out = json!({"kind":"message","role":d["role"],"parts":d["parts"],"messageId":d["messageId"].as_str().map_or_else(uuid,str::to_string)});
    if !tid.is_empty() {
        out["taskId"] = tid.into()
    }
    if !cid.is_empty() {
        out["contextId"] = cid.into()
    }
    Ok(out)
}
fn task_reply(raw: &Value, modern: bool, tid: &str, cid: &str) -> GatewayResult {
    let state = str_field(&raw["status"], "state");
    let state = if modern {
        state
            .strip_prefix("TASK_STATE_")
            .unwrap_or(state)
            .to_ascii_lowercase()
            .replace('_', "-")
    } else {
        state.to_string()
    };
    check(matches!(
        state.as_str(),
        "submitted"
            | "working"
            | "completed"
            | "failed"
            | "canceled"
            | "input-required"
            | "rejected"
            | "auth-required"
            | "unknown"
    ))?;
    let mut task = json!({"kind":"task","id":tid,"status":{"state":state}});
    if !cid.is_empty() {
        task["contextId"] = cid.into()
    }
    if let Some(t) = raw["status"]["timestamp"].as_str() {
        task["status"]["timestamp"] = t.into()
    }
    if let Some(m) = raw["status"].get("message").filter(|v| !v.is_null()) {
        task["status"]["message"] = reply(m, modern, tid, cid)?
    }
    if let Some(history) = raw.get("history").filter(|v| !v.is_null()) {
        task["history"] = Value::Array(
            history
                .as_array()
                .ok_or_else(invalid)?
                .iter()
                .map(|m| reply(m, modern, tid, cid))
                .collect::<GatewayResult<_>>()?,
        );
    }
    if let Some(artifacts) = raw.get("artifacts").filter(|v| !v.is_null()) {
        let mut entries = vec![];
        for a in artifacts.as_array().ok_or_else(invalid)? {
            check(a["parts"].is_array())?;
            let v = if modern {
                read_message(a.clone())
            } else {
                a.clone()
            };
            let mut item = json!({});
            for field in ["artifactId", "name", "description", "parts"] {
                if let Some(x) = v.get(field) {
                    item[field] = x.clone()
                }
            }
            entries.push(item)
        }
        task["artifacts"] = Value::Array(entries)
    }
    Ok(task)
}
impl Agents {
    async fn resolve(&self, c: &Call, id: &str) -> GatewayResult {
        let v = self
            .store
            .get(&key(c, id))
            .await
            .map_err(|_| missing())?
            .ok_or_else(missing)?;
        let peer = self
            .routes
            .get(str_field(&v, "selector"))
            .ok_or_else(missing)?;
        if url::Url::parse(str_field(&v, "endpoint")).as_ref().ok() != Some(&peer.url)
            || v.get("owner") != Some(&owner(c))
            || v["tenant"] != json!(c.principal.tenant)
            || !c.principal.has(&peer.scopes)
            || !c.principal.has(&self.local.scopes)
        {
            return Err(missing());
        }
        Ok(v)
    }
    async fn task(self: Arc<Self>, params: Value, c: Call, cancel: bool) -> GatewayResult {
        let id = str_field(&params, "id");
        if !id.starts_with(TASK) {
            return match if cancel {
                &self.local.on_cancel_task
            } else {
                &self.local.on_get_task
            } {
                Some(local) => local(params, c).await,
                None => Ok(Value::Null),
            };
        }
        let prior = self.resolve(&c, id).await?;
        if str_field(&prior, "taskId").is_empty() {
            return Err(missing());
        }
        self.delegate(&c, str_field(&prior, "selector"), &prior, id, None, cancel)
            .await
            .map_err(|_| failed())
    }
    async fn message(self: Arc<Self>, m: Value, c: Call) -> GatewayResult {
        let tid = str_field(&m, "taskId");
        let cid = str_field(&m, "contextId");
        let task = tid.starts_with(TASK);
        let context = cid.starts_with(CONTEXT);
        let mut metadata = m["metadata"].as_object().cloned().unwrap_or_default();
        let selected = metadata.remove(SELECTOR);
        if selected.is_none() && !task && !context {
            return match &self.local.on_message {
                Some(local) => local(m, c).await,
                None => Err(GatewayError::public(
                    -32004,
                    "Select a federated agent skill.",
                )),
            };
        }
        let prior = if task || context {
            self.resolve(&c, if task { tid } else { cid }).await?
        } else {
            Value::Null
        };
        let selector = selected
            .as_ref()
            .unwrap_or(&prior["selector"])
            .as_str()
            .unwrap_or_default();
        let denied =
            || GatewayError::public(-32602, "Invalid federated agent selection or message.");
        let peer = self.routes.get(selector).ok_or_else(denied)?;
        if (!prior.is_null() && selector != prior["selector"])
            || m.get("taskId").is_some() && !task
            || m.get("contextId").is_some() && (!context || cid != prior["localContext"])
            || m.get("messageId").is_some_and(|id| !id.is_string())
            || m["parts"].as_array().is_none_or(Vec::is_empty)
            || m["role"] != "user"
        {
            return Err(denied());
        }
        if !c.principal.has(&peer.scopes) {
            return Err(GatewayError::public(
                -32600,
                "Insufficient scope for this skill.",
            ));
        }
        metadata.remove("owner");
        let mut out = json!({"kind":"message","role":"user","parts":m["parts"],"messageId":m["messageId"].as_str().map_or_else(uuid,str::to_string)});
        if !metadata.is_empty() {
            out["metadata"] = Value::Object(metadata)
        }
        for id in ["taskId", "contextId"] {
            if prior[id].is_string() {
                out[id] = prior[id].clone()
            }
        }
        self.delegate(&c, selector, &prior, tid, Some(out), false)
            .await
            .map_err(|_| failed())
    }
    async fn delegate(
        &self,
        c: &Call,
        selector: &str,
        prior: &Value,
        local_id: &str,
        message: Option<Value>,
        cancel: bool,
    ) -> GatewayResult {
        let peer = self.routes.get(selector).ok_or_else(invalid)?;
        let modern = peer.version == "1.0";
        let send = message.is_some();
        let (method, params) = if let Some(msg) = message {
            let mut params = json!({"message":if modern{to_modern(msg)}else{msg}});
            if !c.accepted_output_modes.is_empty() {
                params["configuration"] = json!({"acceptedOutputModes":c.accepted_output_modes})
            }
            (
                if modern {
                    "SendMessage"
                } else {
                    "message/send"
                },
                params,
            )
        } else {
            let method = match (modern, cancel) {
                (true, true) => "CancelTask",
                (true, false) => "GetTask",
                (false, true) => "tasks/cancel",
                _ => "tasks/get",
            };
            (method, json!({"id":prior["taskId"]}))
        };
        let result = tokio::select! {
        r=peer.agent_exchange(method,params)=>r?,
        _=c.cancellation.cancelled()=>return Err(failed())
        };
        let (raw, is_message) = if send && modern {
            let is_msg = !result["message"].is_null();
            check(is_msg == result["task"].is_null())?;
            (&result[if is_msg { "message" } else { "task" }], is_msg)
        } else {
            (&result, send && result["kind"] == "message")
        };
        check(raw["contextId"].is_null() || raw["contextId"].is_string())?;
        let old = str_field(prior, "contextId");
        let mut remote = str_field(raw, "contextId");
        if remote.is_empty() {
            remote = old
        } else {
            check(old.is_empty() || old == remote)?
        }
        let mut cid = str_field(prior, "localContext").to_string();
        if cid.is_empty() && !remote.is_empty() {
            cid = format!("{CONTEXT}{}", uuid())
        }
        let mut base = json!({"selector":selector,"endpoint":peer.url.as_str(),"owner":owner(c)});
        if let Some(tenant) = &c.principal.tenant {
            base["tenant"] = tenant.as_str().into()
        }
        if !remote.is_empty() {
            base["contextId"] = remote.into();
            base["localContext"] = json!(cid)
        }
        let mut remote_id = str_field(prior, "taskId");
        let mut tid = local_id.to_owned();
        let value = if is_message {
            check(raw["taskId"].is_null() || raw["taskId"] == remote_id)?;
            let msg = reply(raw, modern, &tid, &cid)?;
            check(msg["role"] == "agent")?;
            msg
        } else {
            let next = str_field(raw, "id");
            check(
                (modern || raw["kind"] == "task")
                    && !next.is_empty()
                    && (remote_id.is_empty() || remote_id == next),
            )?;
            remote_id = next;
            if tid.is_empty() {
                tid = format!("{TASK}{}", uuid())
            }
            let mut task = task_reply(raw, modern, &tid, &cid)?;
            if !c.principal.anonymous {
                task["metadata"]["owner"] = json!(c.principal.id);
            }
            if let Some(tenant) = &c.principal.tenant {
                task["metadata"]["tenant"] = tenant.as_str().into();
            }
            task
        };
        let ttl = Some(Duration::from_secs(86400));
        if !cid.is_empty() {
            self.store
                .set(&key(c, &cid), base.clone(), ttl)
                .await
                .map_err(|_| failed())?
        }
        if !tid.is_empty() && !remote_id.is_empty() {
            base["taskId"] = remote_id.into();
            self.store
                .set(&key(c, &tid), base, ttl)
                .await
                .map_err(|_| failed())?
        }
        Ok(value)
    }
}

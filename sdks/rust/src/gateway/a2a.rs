use super::*;
use crate::state::SharedStore;
use futures_util::{StreamExt, stream::BoxStream};
use std::{
    sync::{Mutex, Weak},
    time::Duration,
};

#[derive(Clone, Copy, Debug, serde::Serialize)]
pub struct ReplyModes {
    pub text: bool,
    pub data: bool,
    pub supported: bool,
}
/// Check the peer's media ranges before invoking an application handler.
pub fn a2a_reply_modes(accepted: &[String]) -> ReplyModes {
    let (mut text, mut data) = (accepted.is_empty(), accepted.is_empty());
    for raw in accepted {
        match raw
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "*/*" => {
                text = true;
                data = true;
            }
            "text/plain" | "text/*" => text = true,
            "application/json" | "application/*" => data = true,
            _ => {}
        }
    }
    ReplyModes {
        text,
        data,
        supported: text || data,
    }
}
/// Public response or a safe error string. Data-only clients skip the text copy.
pub fn a2a_reply_parts(value: &Value, accepted: &[String]) -> Vec<Value> {
    let modes = a2a_reply_modes(accepted);
    if let Some(msg) = value.as_str() {
        return if modes.data && !modes.text {
            vec![json!({"kind":"data","data":{"error":msg}})]
        } else {
            vec![json!({"kind":"text","text":msg})]
        };
    }
    if !modes.supported {
        return vec![
            json!({"kind":"text","text":"Please request text/plain or application/json."}),
        ];
    }
    let mut parts = vec![];
    if modes.text {
        parts.push(json!({"kind":"text","text":value.to_string()}))
    }
    if modes.data {
        parts.push(json!({"kind":"data","data":value}))
    }
    parts
}

mod tasks;
pub use tasks::{AgentTaskStore, MemoryTaskStore, StateTaskStore, TaskChange, TaskMutation};
pub type AgentStream = Arc<dyn Fn(Value, Call) -> BoxStream<'static, GatewayResult> + Send + Sync>;
pub type TaskOwner = Arc<dyn Fn(&Value) -> Option<String> + Send + Sync>;
#[derive(Clone, Default)]
pub struct AgentOptions {
    pub public: bool,
    pub provider: Option<Value>,
    pub documentation_url: Option<String>,
    pub skills: Vec<Value>,
    pub scopes: Vec<String>,
    pub on_message: Option<Handler>,
    pub on_get_task: Option<Handler>,
    pub on_cancel_task: Option<Handler>,
    pub stream: Option<AgentStream>,
    pub store: Option<Arc<dyn AgentTaskStore>>,
    pub task_owner: Option<TaskOwner>,
}
pub(super) const DELEGATED_TASK_PREFIX: &str = "agf-task-";

pub(super) struct Runtime {
    pub(super) delegated: bool,
    store: Arc<dyn AgentTaskStore>,
    active: Mutex<HashMap<String, HashMap<String, CancellationToken>>>,
    updates: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
}
impl Runtime {
    pub(super) fn new(opts: &AgentOptions) -> Self {
        Self {
            delegated: false,
            store: opts
                .store
                .clone()
                .unwrap_or_else(|| Arc::new(MemoryTaskStore::default())),
            active: Mutex::default(),
            updates: Mutex::default(),
        }
    }

    async fn updating(&self, id: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = {
            let mut locks = self.updates.lock().unwrap();
            if locks.len() >= 64 {
                locks.retain(|_, lock| lock.strong_count() > 0);
            }
            let entry = locks.entry(id.to_owned()).or_default();
            entry.upgrade().unwrap_or_else(|| {
                let lock = Arc::new(tokio::sync::Mutex::new(()));
                *entry = Arc::downgrade(&lock);
                lock
            })
        };
        lock.lock_owned().await
    }
}

struct Active {
    g: Arc<AgentGateway>,
    key: String,
    generation: String,
    token: CancellationToken,
}

impl Active {
    fn bind(&mut self, key: &str) -> GatewayResult<()> {
        if self.key == key {
            return Ok(());
        }
        if !self.key.is_empty() {
            return Err(GatewayError::internal("Handler changed A2A task id"));
        }
        self.key = key.to_string();
        self.g
            .agent
            .active
            .lock()
            .unwrap()
            .entry(self.key.clone())
            .or_default()
            .insert(self.generation.clone(), self.token.clone());
        Ok(())
    }
}

impl Drop for Active {
    fn drop(&mut self) {
        self.token.cancel();
        let mut tasks = self.g.agent.active.lock().unwrap();
        if let Some(entries) = tasks.get_mut(&self.key) {
            entries.remove(&self.generation);
            if entries.is_empty() {
                tasks.remove(&self.key);
            }
        }
    }
}

fn version(req: &HttpRequest) -> &str {
    header(&req.headers, "a2a-version")
        .trim()
        .split('.')
        .next()
        .unwrap_or_default()
}

pub(super) fn modern(req: &HttpRequest) -> bool {
    version(req) == "1"
}
pub(super) fn read_message(mut v: Value) -> Value {
    match v["role"].as_str() {
        Some("ROLE_USER") => v["role"] = "user".into(),
        Some("ROLE_AGENT") => v["role"] = "agent".into(),
        _ => (),
    }
    if let Some(parts) = v["parts"].as_array_mut() {
        for p in parts {
            let meta = p.get("metadata").cloned();
            let name = p.get("filename").cloned();
            let mime = p.get("mediaType").cloned();
            if p["text"].is_string() {
                *p = json!({"kind":"text","text":p["text"]})
            } else if !p["data"].is_null() {
                *p = json!({"kind":"data","data":p["data"]})
            } else if p["url"].is_string() {
                *p = json!({"kind":"file","file":{"uri":p["url"]}})
            } else if p["raw"].is_string() {
                *p = json!({"kind":"file","file":{"bytes":p["raw"]}})
            }
            if p["kind"] == "file" && p["file"].is_object() {
                if let Some(name) = name {
                    p["file"]["name"] = name
                }
                if let Some(mime) = mime {
                    p["file"]["mimeType"] = mime
                }
            }
            if let Some(meta) = meta {
                p["metadata"] = meta;
            }
        }
    }
    for k in ["extensions", "referenceTaskIds"] {
        if v[k].as_array().is_some_and(Vec::is_empty) {
            v.as_object_mut().unwrap().remove(k);
        }
    }
    v
}
pub(super) fn to_modern(mut v: Value) -> Value {
    let Some(o) = v.as_object_mut() else { return v };
    let kind = o.remove("kind");
    match o.get("role").and_then(Value::as_str) {
        Some("user") => {
            o.insert("role".into(), "ROLE_USER".into());
        }
        Some("agent") => {
            o.insert("role".into(), "ROLE_AGENT".into());
        }
        _ => (),
    }
    if let Some(parts) = o.get_mut("parts").and_then(Value::as_array_mut) {
        for p in parts {
            let meta = p.get("metadata").cloned();
            let name = p["file"].get("name").cloned();
            let mime = p["file"].get("mimeType").cloned();
            match str_field(p, "kind") {
                "text" => *p = json!({"text":p["text"]}),
                "data" => *p = json!({"data":p["data"]}),
                "file" if p["file"]["uri"].is_string() => *p = json!({"url":p["file"]["uri"]}),
                "file" if p["file"]["bytes"].is_string() => *p = json!({"raw":p["file"]["bytes"]}),
                _ => (),
            }
            if p.get("url").is_some() || p.get("raw").is_some() {
                if let Some(name) = name {
                    p["filename"] = name
                }
                if let Some(mime) = mime {
                    p["mediaType"] = mime
                }
            }
            if let Some(meta) = meta {
                p["metadata"] = meta;
            }
        }
    }
    if let Some(status) = o.get_mut("status").filter(|v| v.is_object()) {
        if let Some(state) = status["state"].as_str()
            && !state.starts_with("TASK_STATE_")
        {
            status["state"] = format!(
                "TASK_STATE_{}",
                state.replace('-', "_").to_ascii_uppercase()
            )
            .into()
        }
        if let Some(m) = status.get_mut("message") {
            *m = to_modern(m.take())
        }
    }
    for key in ["history", "artifacts"] {
        if let Some(list) = o.get_mut(key).and_then(Value::as_array_mut) {
            for item in list {
                *item = to_modern(item.take())
            }
        }
    }
    if let Some(a) = o.get_mut("artifact") {
        *a = to_modern(a.take());
        o.entry("append").or_insert(false.into());
        o.entry("lastChunk").or_insert(false.into());
    }
    if kind.as_ref().and_then(Value::as_str) == Some("status-update") {
        o.entry("final").or_insert(false.into());
    }
    v
}
fn event(v: Value, is_v1: bool) -> Value {
    if !is_v1 {
        return v;
    }
    let key = match str_field(&v, "kind") {
        "task" => "task",
        "status-update" => "statusUpdate",
        "artifact-update" => "artifactUpdate",
        _ => "message",
    };
    json!({(key):to_modern(v)})
}
fn missing() -> GatewayError {
    GatewayError::public(-32001, "Task not found")
}

fn terminal(task: &Value) -> bool {
    matches!(
        str_field(&task["status"], "state"),
        "completed" | "canceled" | "failed" | "rejected"
    )
}

fn history(mut task: Value, length: Option<i64>) -> Value {
    if let Some(length) = length
        && let Some(map) = task.as_object_mut()
    {
        if length <= 0 {
            map.remove("history");
        } else if let Some(items) = map.get_mut("history").and_then(Value::as_array_mut) {
            items.drain(..items.len().saturating_sub(length as usize));
        }
    }
    task
}

fn artifact(task: &mut Value, item: &Value) {
    if !task["artifacts"].is_array() {
        task["artifacts"] = json!([]);
    }
    let list = task["artifacts"].as_array_mut().unwrap();
    let new = &item["artifact"];
    let id = str_field(new, "artifactId");
    if !id.is_empty()
        && let Some(old) = list.iter_mut().find(|value| value["artifactId"] == id)
    {
        if item["append"] == true
            && let Some(parts) = new["parts"].as_array()
        {
            if !old["parts"].is_array() {
                old["parts"] = json!([]);
            }
            old["parts"]
                .as_array_mut()
                .unwrap()
                .extend(parts.iter().cloned());
        } else {
            *old = new.clone();
        }
    } else {
        list.push(new.clone());
    }
}

impl AgentGateway {
    pub fn agent_card(&self, is_v1: bool) -> Value {
        let o = &self.opts;
        let a = &o.a2a;
        let url = self.absolute("/a2a");
        let mut skills = self.provider("skills").list();
        for skill in &mut skills {
            if let Some(map) = skill.as_object_mut() {
                if map.get("tags").is_none_or(Value::is_null) {
                    map.insert("tags".to_string(), json!([]));
                }
                if is_v1 {
                    for key in [
                        "examples",
                        "inputModes",
                        "outputModes",
                        "securityRequirements",
                    ] {
                        map.entry(key).or_insert(json!([]));
                    }
                }
            }
        }
        let modes = ["text/plain", "application/json"];
        let description = if o.description.is_empty() {
            format!("{} agent endpoint.", o.name)
        } else {
            o.description.clone()
        };
        let mut card = json!({"name":o.name,"description":description,"version":"1.0.0",
 "capabilities":{"streaming":true,"pushNotifications":false},"skills":skills,"defaultInputModes":modes,"defaultOutputModes":modes});
        if let Some(provider) = &a.provider {
            card["provider"] = provider.clone()
        }
        if let Some(doc) = &a.documentation_url {
            card["documentationUrl"] = doc.clone().into()
        }
        let (security, key) = if is_v1 {
            card["supportedInterfaces"] = json!([{"url":url,"protocolBinding":"JSONRPC","protocolVersion":"1.0"},{"url":url,"protocolBinding":"JSONRPC","protocolVersion":"0.3"}]);
            (
                "securityRequirements",
                json!({"apiKeySecurityScheme":{"name":"X-API-Key","location":"header"}}),
            )
        } else {
            card["url"] = url.into();
            card["protocolVersion"] = "0.3.0".into();
            (
                "security",
                json!({"type":"apiKey","name":"Authorization","in":"header","description":"Bearer <api key>"}),
            )
        };
        if !self.keys.is_empty() && is_v1 {
            card["securitySchemes"] =
                json!({"apiKey":key,"bearer":{"httpAuthSecurityScheme":{"scheme":"bearer"}}});
            card[security] =
                json!([{"schemes":{"apiKey":{"list":[]}}},{"schemes":{"bearer":{"list":[]}}}]);
        } else if !self.keys.is_empty() {
            card["securitySchemes"] =
                json!({"apiKey":key,"bearer":{"type":"http","scheme":"bearer"}});
            card[security] = json!([{"apiKey":[]},{"bearer":[]}])
        } else if a.public && !o.required && a.scopes.is_empty() {
            card["securitySchemes"] = json!({});
            card[security] = json!([])
        }
        card
    }
    fn owns(&self, v: &Value, p: &Principal) -> bool {
        if v["metadata"]["tenant"].as_str() != p.tenant.as_deref() {
            return false;
        }
        let owner = if let Some(f) = &self.opts.a2a.task_owner {
            f(v).unwrap_or_default()
        } else {
            str_field(&v["metadata"], "owner").to_owned()
        };
        if p.anonymous {
            matches!(owner.as_str(), "" | "anon" | "anonymous") || owner.starts_with("anon:")
        } else {
            owner == p.id
        }
    }
    async fn persist(
        &self,
        item: &Value,
        p: &Principal,
        active: &mut Active,
    ) -> GatewayResult<Option<Value>> {
        let kind = str_field(item, "kind");
        if !matches!(kind, "task" | "status-update" | "artifact-update") {
            return Ok(None);
        }
        let id = str_field(item, if kind == "task" { "id" } else { "taskId" });
        if id.is_empty() {
            return Ok(None);
        }
        let _lock = self.agent.updating(id).await;
        if kind != "task" && active.key.is_empty() && self.agent.store.get(id).await?.is_none() {
            return Ok(None);
        }
        active.bind(id)?;
        let mutate = |saved: &mut Option<Value>| {
            if let Some(previous) = saved.as_ref() {
                if !self.owns(previous, p) {
                    return Err(missing());
                }
                if terminal(previous) {
                    return Ok(TaskChange::Keep);
                }
            }
            if kind == "task" {
                let mut copy = item.clone();
                let mut meta = saved
                    .as_ref()
                    .and_then(|t| t["metadata"].as_object())
                    .cloned()
                    .unwrap_or_default();
                let owner = meta.get("owner").cloned().unwrap_or_else(|| json!(p.id));
                if let Some(data) = item["metadata"].as_object() {
                    meta.extend(data.clone());
                }
                meta.insert("owner".into(), owner);
                if let Some(tenant) = &p.tenant {
                    meta.insert("tenant".into(), tenant.as_str().into());
                } else {
                    meta.remove("tenant");
                }
                copy["metadata"] = Value::Object(meta);
                *saved = Some(copy);
            } else if let Some(task) = saved {
                if kind == "status-update" {
                    task["status"] = item["status"].clone();
                } else {
                    artifact(task, item);
                }
            } else {
                return Ok(TaskChange::Keep);
            }
            Ok(TaskChange::Save)
        };
        self.agent.store.update(id, &mutate).await
    }
    fn cancel_agent(&self, id: &str) {
        let active = self.agent.active.lock().unwrap().remove(id);
        if let Some(entries) = active {
            for token in entries.into_values() {
                token.cancel();
            }
        }
    }

    async fn agent_task(&self, params: &Value, call: &Call, cancel: bool) -> GatewayResult {
        let id = params["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| GatewayError::input("Invalid params: id is required"))?;
        // Only serialize writes to this task. Slow storage on unrelated tasks
        // must not block cancellation.
        let _lock = if cancel {
            Some(self.agent.updating(id).await)
        } else {
            None
        };
        let reserved = id.starts_with(DELEGATED_TASK_PREFIX);
        if reserved && !self.agent.delegated {
            return Err(missing());
        }
        let saved = self.agent.store.get(id).await?;
        if let Some(task) = &saved
            && !self.owns(task, &call.principal)
        {
            return Err(missing());
        }
        // Revalidate access to immutable delegated results before returning
        // them. A removed peer or changed scope must not turn into a local read.
        let finished = saved.as_ref().filter(|task| terminal(task));
        let custom = if cancel && finished.is_none() {
            &self.opts.a2a.on_cancel_task
        } else {
            &self.opts.a2a.on_get_task
        };
        // A null delegated result hands local task ids back to the built-in store.
        if let Some(f) = custom
            && let found = f(params.clone(), call.clone()).await?
            && !found.is_null()
        {
            let bound = saved.is_some()
                && found["metadata"].get("owner").is_none()
                && found["metadata"].get("tenant").is_none()
                && self.opts.a2a.task_owner.is_none();
            if found["id"] != id || !(bound || self.owns(&found, &call.principal)) {
                return Err(missing());
            }
            if let Some(task) = finished {
                if cancel {
                    return Err(GatewayError::public(-32002, "Task cannot be canceled"));
                }
                return Ok(history(task.clone(), params["historyLength"].as_i64()));
            }
            if cancel {
                if found["status"]["state"] == "canceled" {
                    let snapshot = self
                        .store_canceled(id, &call.principal, Some(&found))
                        .await?;
                    self.cancel_agent(id);
                    return Ok(snapshot);
                }
                return Ok(found);
            }
            return Ok(history(found, params["historyLength"].as_i64()));
        }
        if reserved {
            return Err(missing());
        }
        if cancel {
            let snapshot = self.store_canceled(id, &call.principal, None).await?;
            self.cancel_agent(id);
            Ok(snapshot)
        } else {
            Ok(history(
                saved.ok_or_else(missing)?,
                params["historyLength"].as_i64(),
            ))
        }
    }

    async fn store_canceled(
        &self,
        id: &str,
        p: &Principal,
        remote: Option<&Value>,
    ) -> GatewayResult {
        let mutate = |saved: &mut Option<Value>| {
            if saved.is_none()
                && let Some(remote) = remote
            {
                *saved = Some(remote.clone());
                return Ok(TaskChange::SaveAndReturn);
            }
            let task = saved
                .as_mut()
                .filter(|t| self.owns(t, p))
                .ok_or_else(missing)?;
            if terminal(task) {
                return Err(GatewayError::public(-32002, "Task cannot be canceled"));
            }
            if let Some(remote) = remote {
                task["status"] = remote["status"].clone();
            } else {
                if !task["status"].is_object() {
                    task["status"] = json!({});
                }
                task["status"]["state"] = "canceled".into();
                let ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis();
                if let Some(now) = chrono::DateTime::from_timestamp_millis(ms as i64) {
                    task["status"]["timestamp"] = now.to_rfc3339().into();
                }
            }
            Ok(TaskChange::SaveAndReturn)
        };
        self.agent
            .store
            .update(id, &mutate)
            .await?
            .ok_or_else(missing)
    }

    fn agent_error(&self, id: &Value, e: GatewayError) -> Value {
        if e.code.is_none() {
            self.diagnostic("a2a", "handler", &e.message);
        }
        let msg = if e.code.is_some() || self.opts.expose_errors {
            &e.message
        } else {
            "Internal error"
        };
        mcp::error(id, e.code.unwrap_or(-32603), msg)
    }
    pub(super) async fn a2a_handle(
        self: &Arc<Self>,
        req: Arc<HttpRequest>,
        p: Principal,
    ) -> Response {
        let Ok(body) = serde_json::from_slice::<Value>(&req.body) else {
            return json_response(200, mcp::error(&Value::Null, -32700, "Parse error"));
        };
        let id = mcp::id(&body);
        let bad = |code, text: &str| json_response(200, mcp::error(&id, code, text));
        if body["jsonrpc"] != "2.0" || !body["method"].is_string() {
            return bad(-32600, "Invalid Request");
        }
        if !matches!(version(&req), "" | "0" | "1") {
            return bad(-32009, "Unsupported A2A version");
        }
        let v1 = modern(&req);
        let method = match (v1, str_field(&body, "method")) {
            (true, "SendMessage") => "message/send",
            (true, "SendStreamingMessage") => "message/stream",
            (true, "GetTask") => "tasks/get",
            (true, "CancelTask") => "tasks/cancel",
            (_, v) => v,
        };
        let params = &body["params"];
        let a = &self.opts.a2a;
        let mut call = Call::new(self.clone(), req, p.clone(), id.clone());
        if !p.has(&a.scopes) {
            if matches!(method, "tasks/get" | "tasks/cancel") {
                return bad(-32001, "Task not found");
            }
            return bad(-32600, "Insufficient scope");
        }
        if matches!(method, "tasks/get" | "tasks/cancel") {
            return json_response(
                200,
                match self
                    .agent_task(params, &call, method == "tasks/cancel")
                    .await
                {
                    Ok(task) => mcp::result(&id, if v1 { to_modern(task) } else { task }),
                    Err(e) => self.agent_error(&id, e),
                },
            );
        }
        if !matches!(method, "message/send" | "message/stream") {
            return bad(-32601, "Method not found");
        }
        let streaming = method == "message/stream";
        if !self.agent.delegated
            && str_field(&params["message"], "taskId").starts_with(DELEGATED_TASK_PREFIX)
        {
            return bad(-32001, "Task not found");
        }
        if a.on_message.is_none() && (!streaming || a.stream.is_none()) {
            return bad(-32004, "Method not supported");
        }
        let mut msg = params["message"].clone();
        if !msg["parts"].is_array() {
            return bad(-32602, "Invalid params: message.parts is required");
        }
        if let Some(config) = params.get("configuration").filter(|x| !v1 || !x.is_null()) {
            if !config.is_object() {
                return bad(-32602, "Invalid configuration");
            }
            if let Some(modes) = config
                .get("acceptedOutputModes")
                .filter(|x| !v1 || !x.is_null())
            {
                let Ok(modes) = serde_json::from_value::<Vec<String>>(modes.clone()) else {
                    return bad(-32602, "Invalid output modes");
                };
                if modes.iter().any(|s| s.trim().is_empty()) {
                    return bad(-32602, "Invalid output modes");
                }
                call.accepted_output_modes = modes
            }
        }
        if v1 {
            msg = read_message(msg)
        }
        let mut guard = Active {
            g: self.clone(),
            key: String::new(),
            generation: uuid(),
            token: call.cancellation.clone(),
        };
        if let Some(target) = msg.get("taskId").filter(|x| !x.is_null()) {
            let Some(tid) = target.as_str().filter(|s| !s.is_empty()) else {
                return bad(-32001, "Task not found");
            };
            let _lock = self.agent.updating(tid).await;
            // Lookup includes delegated stores and ownership checks. A client
            // cannot claim a missing task or resume an already terminal one.
            match self.agent_task(&json!({"id":tid}), &call, false).await {
                Ok(t) if terminal(&t) => return bad(-32004, "Task is already terminal"),
                Ok(_) => (),
                Err(e) => return json_response(200, self.agent_error(&id, e)),
            }
            if let Err(e) = guard.bind(tid) {
                return json_response(200, self.agent_error(&id, e));
            }
        }
        let history_limit = params["configuration"]["historyLength"].as_i64();
        let g = self.clone();
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        let rpc_id = id.clone();
        // Keep accepted sends and task updates alive after disconnect.
        // Streams that never established a task stop with their reader.
        tokio::spawn(async move {
            let result = std::panic::AssertUnwindSafe(guard.drive(
                msg,
                call,
                streaming,
                v1,
                history_limit,
                &tx,
            ))
            .catch_unwind()
            .await
            .unwrap_or_else(|_| Err(GatewayError::internal("A2A handler panicked")));
            g.emit(json!({"type":"a2a_message","ok":result.is_ok(),"agent":p.name}));
            if let Err(e) = result {
                let _ = tx.send(g.agent_error(&rpc_id, e)).await;
            }
        });
        if streaming {
            mcp::channel(rx)
        } else {
            json_response(
                200,
                rx.recv()
                    .await
                    .unwrap_or_else(|| mcp::error(&id, -32603, "Internal error")),
            )
        }
    }
}

impl Active {
    async fn drive(
        &mut self,
        msg: Value,
        call: Call,
        streaming: bool,
        v1: bool,
        history_limit: Option<i64>,
        tx: &tokio::sync::mpsc::Sender<Value>,
    ) -> GatewayResult<()> {
        let g = self.g.clone();
        let id = call.id.clone();
        let principal = call.principal.clone();
        let a = &g.opts.a2a;
        let mut events = if let Some(run) = a.stream.as_ref().filter(|_| streaming) {
            run(msg, call)
        } else {
            let handler = a.on_message.as_ref().unwrap().clone();
            futures_util::stream::once(async move { handler(msg, call).await }).boxed()
        };
        loop {
            let (mut value, stop) = tokio::select! {
                biased;
                _=self.token.cancelled()=>{
                    // Give a cooperative handler a bounded opportunity to clean
                    // up, then return the committed cancellation as the last event.
                    let _=tokio::time::timeout(Duration::from_millis(250),events.next()).await;
                    let task=g.agent.store.get(&self.key).await?
                        .filter(|v|g.owns(v,&principal) && terminal(v))
                        .ok_or_else(||GatewayError::public(-32002,"Task canceled"))?;
                    (task,true)
                }
                _=tx.closed(), if streaming && self.key.is_empty()=>break,
                item=events.next()=>{
                    let Some(item)=item else {break;};
                    let item=item?;
                    match g.persist(&item,&principal,self).await? {
                        Some(task)=>(task,true),
                        None=>(item,false),
                    }
                }
            };
            if value["kind"] == "task" {
                value = history(value, history_limit);
            }
            if !tx.is_closed() {
                let response = mcp::result(&id, event(value, v1));
                if stop {
                    let _ = tx.send(response).await;
                } else {
                    tokio::select! {
                        biased;
                        _=self.token.cancelled()=>continue,
                        _=tx.send(response)=>(),
                    }
                }
            }
            if stop || !streaming {
                break;
            }
        }
        Ok(())
    }
}

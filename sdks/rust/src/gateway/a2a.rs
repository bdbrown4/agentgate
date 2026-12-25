use super::*;
use crate::state::SharedStore;
use futures_util::{StreamExt, stream::BoxStream};
use std::{collections::VecDeque, sync::Mutex, time::Duration};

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

/// A version-independent task and ownership record with optional expiry.
pub struct StateTaskStore {
    pub store: SharedStore,
    pub ttl: Option<Duration>,
}
#[async_trait]
impl AgentTaskStore for StateTaskStore {
    async fn get(&self, id: &str) -> GatewayResult<Option<Value>> {
        self.store
            .get(&format!("a2a:task:{id}"))
            .await
            .map_err(|_| GatewayError::internal("Cannot read A2A task"))
    }
    async fn set(&self, task: Value) -> GatewayResult<()> {
        let id = str_field(&task, "id");
        if id.is_empty() {
            return Err(GatewayError::internal("Missing task id"));
        }
        self.store
            .set(&format!("a2a:task:{id}"), task, self.ttl)
            .await
            .map_err(|_| GatewayError::internal("Cannot save A2A task"))
    }
}

#[async_trait]
pub trait AgentTaskStore: Send + Sync {
    async fn get(&self, id: &str) -> GatewayResult<Option<Value>>;
    async fn set(&self, task: Value) -> GatewayResult<()>;
}
pub struct MemoryTaskStore {
    limit: usize,
    tasks: Mutex<VecDeque<(String, Value)>>,
}
impl MemoryTaskStore {
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            tasks: Mutex::new(VecDeque::new()),
        }
    }
}
impl Default for MemoryTaskStore {
    fn default() -> Self {
        Self::new(1000)
    }
}
#[async_trait]
impl AgentTaskStore for MemoryTaskStore {
    async fn get(&self, id: &str) -> GatewayResult<Option<Value>> {
        Ok(self
            .tasks
            .lock()
            .unwrap()
            .iter()
            .find(|(key, _)| key == id)
            .map(|(_, v)| v.clone()))
    }
    async fn set(&self, task: Value) -> GatewayResult<()> {
        let mut tasks = self.tasks.lock().unwrap();
        let key = str_field(&task, "id").to_owned();
        if key.is_empty() {
            return Err(GatewayError::internal("Missing task id"));
        }
        tasks.retain(|(id, _)| id != &key);
        tasks.push_back((key, task));
        if tasks.len() > self.limit {
            tasks.pop_front();
        }
        Ok(())
    }
}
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
pub(super) struct Runtime {
    store: Arc<dyn AgentTaskStore>,
    active: Mutex<HashMap<String, (String, CancellationToken)>>,
    update: tokio::sync::Mutex<()>,
}
impl Runtime {
    pub(super) fn new(opts: &AgentOptions) -> Self {
        Self {
            store: opts
                .store
                .clone()
                .unwrap_or_else(|| Arc::new(MemoryTaskStore::default())),
            active: Mutex::default(),
            update: tokio::sync::Mutex::new(()),
        }
    }
}
struct Active {
    g: Arc<AgentGateway>,
    key: String,
    generation: String,
    token: CancellationToken,
}
impl Drop for Active {
    fn drop(&mut self) {
        self.token.cancel();
        let mut tasks = self.g.agent.active.lock().unwrap();
        if tasks
            .get(&self.key)
            .is_some_and(|(generation, _)| generation == &self.generation)
        {
            tasks.remove(&self.key);
        }
    }
}
pub(super) fn modern(req: &HttpRequest) -> bool {
    header(&req.headers, "a2a-version")
        .trim()
        .trim_start_matches('0')
        .starts_with(|c: char| c.is_ascii_digit())
}
pub(super) fn read_message(mut v: Value) -> Value {
    match v["role"].as_str() {
        Some("ROLE_USER") => v["role"] = "user".into(),
        Some("ROLE_AGENT") => v["role"] = "agent".into(),
        _ => (),
    }
    if let Some(parts) = v["parts"].as_array_mut() {
        for p in parts {
            if p["text"].is_string() {
                *p = json!({"kind":"text","text":p["text"]})
            } else if p.get("data").is_some() {
                *p = json!({"kind":"data","data":p["data"]})
            } else if p["url"].is_string() {
                *p = json!({"kind":"file","file":{"uri":p["url"]}})
            } else if p["raw"].is_string() {
                *p = json!({"kind":"file","file":{"bytes":p["raw"]}})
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
            match str_field(p, "kind") {
                "text" => *p = json!({"text":p["text"]}),
                "data" => *p = json!({"data":p["data"]}),
                "file" if p["file"]["uri"].is_string() => *p = json!({"url":p["file"]["uri"]}),
                "file" if p["file"]["bytes"].is_string() => *p = json!({"raw":p["file"]["bytes"]}),
                _ => (),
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
fn missing(id: &str) -> GatewayError {
    GatewayError::public(-32001, format!("Task not found: {id}"))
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
                json!({"type":"apiKey","name":"X-API-Key","in":"header"}),
            )
        } else {
            card["url"] = url.into();
            card["protocolVersion"] = "0.3.0".into();
            (
                "security",
                json!({"type":"apiKey","name":"Authorization","in":"header","description":"Bearer <api key>"}),
            )
        };
        if !self.keys.is_empty() {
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
    async fn persist(&self, item: &Value, p: &Principal) -> GatewayResult<()> {
        let kind = str_field(item, "kind");
        if !matches!(kind, "task" | "status-update" | "artifact-update") {
            return Ok(());
        }
        let id = str_field(item, if kind == "task" { "id" } else { "taskId" });
        if id.is_empty() {
            return Ok(());
        }
        let _lock = self.agent.update.lock().await;
        let saved = self.agent.store.get(id).await?;
        if saved.as_ref().is_some_and(|t| !self.owns(t, p)) {
            return Err(missing(id));
        }
        if kind == "task" {
            let mut copy = item.clone();
            let mut meta = saved
                .as_ref()
                .and_then(|t| t["metadata"].as_object())
                .cloned()
                .unwrap_or_default();
            let owner = meta
                .get("owner")
                .cloned()
                .unwrap_or_else(|| p.id.clone().into());
            if let Some(data) = item["metadata"].as_object() {
                meta.extend(data.clone())
            }
            meta.insert("owner".into(), owner);
            copy["metadata"] = Value::Object(meta);
            self.agent.store.set(copy).await?;
        } else if let Some(mut task) = saved {
            if kind == "status-update" {
                task["status"] = item["status"].clone()
            } else {
                if !task["artifacts"].is_array() {
                    task["artifacts"] = json!([])
                }
                task["artifacts"]
                    .as_array_mut()
                    .unwrap()
                    .push(item["artifact"].clone())
            }
            self.agent.store.set(task).await?;
        }
        Ok(())
    }
    fn cancel_agent(&self, id: &str) {
        if let Some((_, token)) = self.agent.active.lock().unwrap().get(id) {
            token.cancel()
        }
    }
    async fn agent_task(&self, params: &Value, call: &Call, cancel: bool) -> GatewayResult {
        let id = params["id"]
            .as_str()
            .ok_or_else(|| GatewayError::public(-32602, "Invalid params: id is required"))?;
        let saved = self.agent.store.get(id).await?;
        if saved
            .as_ref()
            .is_some_and(|t| !self.owns(t, &call.principal))
        {
            return Err(missing(id));
        }
        let custom = if cancel {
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
                && found["id"] == id
                && found["metadata"].get("owner").is_none()
                && self.opts.a2a.task_owner.is_none();
            if !(bound || self.owns(&found, &call.principal)) {
                return Err(missing(id));
            }
            if cancel {
                self.cancel_agent(id)
            }
            return Ok(found);
        }
        let mut task = saved.ok_or_else(|| missing(id))?;
        if cancel {
            let _lock = self.agent.update.lock().await;
            task = self
                .agent
                .store
                .get(id)
                .await?
                .filter(|t| self.owns(t, &call.principal))
                .ok_or_else(|| missing(id))?;
            if matches!(
                str_field(&task["status"], "state"),
                "completed" | "canceled" | "failed" | "rejected"
            ) {
                return Err(GatewayError::public(-32002, "Task cannot be canceled"));
            }
            self.cancel_agent(id);
            task["status"]["state"] = "canceled".into();
            let ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            if let Some(now) = chrono::DateTime::from_timestamp_millis(ms as i64) {
                task["status"]["timestamp"] = now.to_rfc3339().into()
            }
            self.agent.store.set(task.clone()).await?
        } else if let Some(length) = params["historyLength"].as_i64() {
            if length <= 0 {
                task.as_object_mut().unwrap().remove("history");
            } else if let Some(a) = task.get_mut("history").and_then(Value::as_array_mut) {
                a.drain(..a.len().saturating_sub(length as usize));
            }
        }
        Ok(task)
    }
    fn agent_error(&self, id: &Value, e: GatewayError) -> Value {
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
        if a.on_message.is_none() && (!streaming || a.stream.is_none()) {
            return bad(-32004, "Method not supported");
        }
        if !p.has(&a.scopes) {
            return bad(-32600, "Insufficient scope");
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
        let tid = str_field(&msg, "taskId").to_owned();
        let generation = uuid();
        if !tid.is_empty() {
            match self.agent.store.get(&tid).await {
                Ok(Some(t)) if !self.owns(&t, &p) => return bad(-32001, "Task not found"),
                Err(e) => return json_response(200, self.agent_error(&id, e)),
                _ => (),
            }
            self.agent
                .active
                .lock()
                .unwrap()
                .insert(tid.clone(), (generation.clone(), call.cancellation.clone()));
        }
        let guard = Active {
            g: self.clone(),
            key: tid,
            generation,
            token: call.cancellation.clone(),
        };
        let events: BoxStream<'static, GatewayResult> = if let Some(run) =
            a.stream.as_ref().filter(|_| streaming)
        {
            run(msg, call)
        } else {
            let handler = a.on_message.as_ref().unwrap();
            let value = tokio::select! {_=guard.token.cancelled()=>return bad(-32002,"Task canceled"),v=handler(msg,call)=>match v{Ok(v)=>v,Err(e)=>return json_response(200,self.agent_error(&id,e))}};
            if !streaming {
                if let Err(e) = self.persist(&value, &p).await {
                    return json_response(200, self.agent_error(&id, e));
                }
                self.emit(json!({"type":"a2a_message","ok":true,"agent":p.name}));
                return json_response(200, mcp::result(&id, event(value, v1)));
            }
            futures_util::stream::once(async move { Ok(value) }).boxed()
        };
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        tokio::spawn(async move {
            let mut events = events;
            loop {
                let next = tokio::select! {_=tx.closed()=>break,_=guard.token.cancelled()=>break,item=events.next()=>item};
                let Some(item) = next else { break };
                let payload = match item {
                    Ok(v) => match guard.g.persist(&v, &p).await {
                        Ok(()) => mcp::result(&id, event(v, v1)),
                        Err(e) => guard.g.agent_error(&id, e),
                    },
                    Err(e) => guard.g.agent_error(&id, e),
                };
                let done = payload.get("error").is_some();
                if tx.send(payload).await.is_err() || done {
                    break;
                }
            }
        });
        mcp::channel(rx)
    }
}

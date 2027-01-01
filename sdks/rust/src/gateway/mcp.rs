use super::*;
use base64::prelude::*;
use futures_util::StreamExt;
use std::{convert::Infallible, sync::Mutex, time::Duration};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

const PROTOCOL: &str = "io.modelcontextprotocol/protocolVersion";
const CAPS: &str = "io.modelcontextprotocol/clientCapabilities";
const INFO: &str = "io.modelcontextprotocol/serverInfo";

pub(super) fn id(body: &Value) -> Value {
    match &body["id"] {
        v @ (Value::String(_) | Value::Number(_)) => v.clone(),
        _ => Value::Null,
    }
}
pub(super) fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
pub(super) fn result(id: &Value, data: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":data})
}
fn failure(message: &str) -> Value {
    json!({"isError":true,"content":[{"type":"text","text":message}]})
}
fn decode(s: &str) -> Option<String> {
    if let Some(raw) = s
        .strip_prefix("=?base64?")
        .and_then(|s| s.strip_suffix("?="))
    {
        return String::from_utf8(BASE64_STANDARD.decode(raw).ok()?).ok();
    }
    Some(s.to_owned())
}
fn frame(value: &Value) -> String {
    format!("event: message\ndata: {value}\n\n")
}
fn stream(r: &mut Response) {
    set(r.headers_mut(), "content-type", "text/event-stream");
    set(r.headers_mut(), "cache-control", "no-cache")
}
pub(super) fn channel(rx: mpsc::Receiver<Value>) -> Response {
    let stream_body =
        Body::from_stream(ReceiverStream::new(rx).map(|v| Ok::<_, Infallible>(frame(&v))));
    let mut out = stream_body.into_response();
    stream(&mut out);
    out
}
fn session_not_found() -> Response {
    json_response(404, error(&Value::Null, -32001, "Session not found"))
}

/// Bound stateful MCP sessions across the gateway and per caller.
/// Anonymous callers share one allocation, not one per session identifier.
#[derive(Clone, Copy)]
pub struct McpSessionLimits {
    pub total: usize,
    pub per_principal: usize,
}
impl Default for McpSessionLimits {
    fn default() -> Self {
        Self {
            total: 1000,
            per_principal: 100,
        }
    }
}

struct Session {
    owner: String,
    tenant: Option<String>,
    anonymous: bool,
    version: String,
    last_used: Instant,
    streams: Vec<mpsc::Sender<String>>,
}
type Key = (String, String, String);
type ActiveCalls = HashMap<Key, Vec<Arc<CancellationToken>>>;
/// The application may use the cloned handle to notify or disconnect active sessions.
#[derive(Clone, Default)]
pub struct McpRuntime {
    sessions: Arc<Mutex<HashMap<String, Session>>>,
    active: Arc<Mutex<ActiveCalls>>,
}
struct Guard<'a>(&'a McpRuntime, Key, Arc<CancellationToken>);
impl Drop for Guard<'_> {
    fn drop(&mut self) {
        self.2.cancel();
        let mut calls = self.0.active.lock().unwrap();
        if let Some(group) = calls.get_mut(&self.1) {
            group.retain(|other| !Arc::ptr_eq(other, &self.2));
            if group.is_empty() {
                calls.remove(&self.1);
            }
        }
    }
}
impl McpRuntime {
    fn start(&self, p: &Principal, version: String, limits: McpSessionLimits) -> Option<String> {
        let mut sessions = self.sessions.lock().unwrap();
        let calls = self.active.lock().unwrap();
        let busy: HashSet<_> = calls.keys().map(|(_, sid, _)| sid.as_str()).collect();
        sessions.retain(|sid, s| {
            s.streams.retain(|tx| !tx.is_closed());
            !s.streams.is_empty()
                || busy.contains(sid.as_str())
                || s.last_used.elapsed() < Duration::from_secs(3600)
        });
        let own = |s: &Session| {
            if p.anonymous {
                s.anonymous
            } else {
                !s.anonymous && s.owner == p.id && s.tenant == p.tenant
            }
        };
        if sessions.len() >= limits.total
            || sessions.values().filter(|s| own(s)).count() >= limits.per_principal
        {
            // Never evict another principal or an active stream or call.
            let idle = sessions
                .iter()
                .filter(|(sid, s)| own(s) && s.streams.is_empty() && !busy.contains(sid.as_str()))
                .min_by_key(|(_, s)| s.last_used)?
                .0
                .clone();
            sessions.remove(&idle);
        }
        let sid = uuid();
        let owner = if p.anonymous {
            Principal::guest(&sid).id
        } else {
            p.id.clone()
        };
        sessions.insert(
            sid.clone(),
            Session {
                owner,
                tenant: p.tenant.clone(),
                anonymous: p.anonymous,
                version,
                last_used: Instant::now(),
                streams: vec![],
            },
        );
        Some(sid)
    }
    fn version(&self, sid: &str, p: &Principal) -> Option<String> {
        self.sessions
            .lock()
            .unwrap()
            .get_mut(sid)
            .filter(|s| s.owner == p.id && s.tenant == p.tenant && s.anonymous == p.anonymous)
            .map(|s| {
                s.last_used = Instant::now();
                s.version.clone()
            })
    }
    pub fn ids(&self) -> Vec<String> {
        self.sessions.lock().unwrap().keys().cloned().collect()
    }
    pub fn close(&self, sid: &str) -> bool {
        self.sessions.lock().unwrap().remove(sid).is_some()
    }
    /// End outstanding notification streams at graceful shutdown.
    pub fn close_all(&self) {
        self.sessions.lock().unwrap().clear();
    }
    pub fn send(&self, sid: &str, value: &Value) -> bool {
        let mut sessions = self.sessions.lock().unwrap();
        let Some(s) = sessions.get_mut(sid) else {
            return false;
        };
        let data = frame(value);
        s.streams.retain(|tx| tx.try_send(data.clone()).is_ok());
        true
    }
    pub fn broadcast(&self, value: &Value) {
        for key in self.ids() {
            self.send(&key, value);
        }
    }

    fn connection(&self, sid: &str, req: &HttpRequest, p: &Principal, modern: bool) -> Response {
        if modern {
            return empty(405);
        }
        if req.method == Method::DELETE && p.anonymous {
            let mut r = empty(405);
            set(r.headers_mut(), "allow", "GET, POST");
            return r;
        }
        if req.method == Method::GET {
            let (q, explicit) =
                discovery::preference(header(&req.headers, "accept"), "text/event-stream");
            if sid.is_empty() || q == 0.0 || !explicit {
                return json_response(
                    400,
                    error(
                        &Value::Null,
                        -32600,
                        "Session id and text/event-stream required",
                    ),
                );
            }
        }
        let mut sessions = self.sessions.lock().unwrap();
        let Some(session) = sessions
            .get_mut(sid)
            .filter(|s| s.owner == p.id && s.tenant == p.tenant && s.anonymous == p.anonymous)
        else {
            return session_not_found();
        };
        if req.method == Method::DELETE {
            sessions.remove(sid);
            return empty(204);
        }
        session.last_used = Instant::now();
        session.streams.retain(|tx| !tx.is_closed());
        if session.streams.len() >= 5 {
            return json_response(
                400,
                error(
                    &Value::Null,
                    -32600,
                    "Too many open streams for this session",
                ),
            );
        }
        let (tx, rx) = mpsc::channel(64);
        let _ = tx.try_send(": connected\n\n".to_owned());
        session.streams.push(tx);
        let events = futures_util::stream::unfold(rx, |mut rx| async move {
            let message = tokio::time::timeout(Duration::from_secs(15), rx.recv())
                .await
                .unwrap_or_else(|_| Some(": ping\n\n".into()))?;
            Some((Ok::<_, Infallible>(message), rx))
        });
        let mut reply = Body::from_stream(events).into_response();
        stream(&mut reply);
        reply
    }
}

struct RequestMode<'a> {
    request: &'a Arc<HttpRequest>,
    caller: &'a Principal,
    sid: &'a str,
    modern: bool,
}
impl AgentGateway {
    pub(super) async fn mcp_handle(
        self: &Arc<Self>,
        request: Arc<HttpRequest>,
        p: Principal,
    ) -> Response {
        let h = &request.headers;
        let version = header(h, "mcp-protocol-version");
        let sid = header(h, "mcp-session-id");
        if request.method != Method::POST {
            return self.mcp.connection(sid, &request, &p, version >= CURRENT);
        }
        let Ok(raw) = serde_json::from_slice::<Value>(&request.body) else {
            return json_response(400, error(&Value::Null, -32700, "Parse error"));
        };
        let rid = id(&raw);
        let params = &raw["params"];
        let meta = &params["_meta"];
        let mv = str_field(meta, PROTOCOL);
        let method = str_field(&raw, "method");
        let modern = if version.is_empty() {
            mv >= CURRENT
        } else {
            version >= CURRENT
        };
        let negotiated = self.mcp.version(sid, &p);
        if !modern && !sid.is_empty() && negotiated.is_none() {
            return session_not_found();
        }
        let bad = |code, reason: &str| json_response(400, error(&rid, code, reason));
        if !version.is_empty() && !self.versions.iter().any(|v| v == version) {
            if modern {
                let mut issue = error(&rid, -32022, "Unsupported protocol version");
                issue["error"]["data"] = json!({"supported":self.versions,"requested":version});
                return json_response(400, issue);
            }
            return bad(
                -32600,
                &format!("Unsupported MCP-Protocol-Version: {version}"),
            );
        }
        if modern {
            if version.is_empty() {
                return json_response(
                    400,
                    error(
                        &Value::Null,
                        -32020,
                        "MCP-Protocol-Version header is required",
                    ),
                );
            }
            if !meta[PROTOCOL].is_string() || !meta[CAPS].is_object() {
                return bad(-32602, "Missing protocol version or client capabilities");
            }
            if version != mv || method.is_empty() || header(h, "mcp-method") != method {
                return bad(-32020, "Protocol or method header mismatch");
            }
            let k = match method {
                "tools/call" | "prompts/get" => Some("name"),
                "resources/read" => Some("uri"),
                _ => None,
            };
            if let Some(expected) = k.and_then(|name| params.get(name)) {
                let actual = header(h, "mcp-name");
                if actual.is_empty() || decode(actual).as_deref() != expected.as_str() {
                    return bad(-32020, "Mcp-Name header mismatch");
                }
            }
        }
        let accept = h
            .get("accept")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/json");
        let (q, explicit) = discovery::preference(accept, "text/event-stream");
        let plain = discovery::preference(accept, "application/json").0;
        if q == 0.0 && plain == 0.0 {
            return json_response(
                406,
                error(
                    &rid,
                    -32000,
                    "Accept must allow application/json or text/event-stream",
                ),
            );
        }
        let as_stream = q > plain || q == plain && explicit && meta.get("progressToken").is_some();
        if as_stream
            && meta.get("progressToken").is_some()
            && method == "tools/call"
            && raw.get("id").is_some()
        {
            let (tx, rx) = mpsc::channel(64);
            let gateway = self.clone();
            let sid = sid.to_owned();
            tokio::spawn(async move {
                let mode = RequestMode {
                    request: &request,
                    caller: &p,
                    sid: &sid,
                    modern,
                };
                let mut fields = HeaderMap::new();
                tokio::select! {
                _=tx.closed()=>(),
                output=gateway.mcp_dispatch(&mode,&raw,&mut fields,Some(tx.clone()))=>{
                if let Some(value)=output{let _=tx.send(value).await;}
                }
                }
            });
            let mut out = channel(rx);
            discovery::vary(out.headers_mut(), "Accept");
            return out;
        }
        let mut headers = HeaderMap::new();
        let mode = RequestMode {
            request: &request,
            caller: &p,
            sid,
            modern,
        };
        let reply = if let Some(batch) = raw.as_array() {
            if !version.is_empty() && negotiated.as_ref().is_some_and(|v| v != version) {
                return bad(-32600, "Version does not match session");
            }
            if batch.is_empty()
                || batch.len() > 256
                || negotiated.as_deref().unwrap_or(version) >= "2025-06-18"
            {
                Some(error(&Value::Null, -32600, "Invalid or unsupported batch"))
            } else {
                let mut list = vec![];
                for item in batch {
                    if let Some(v) = self.mcp_dispatch(&mode, item, &mut headers, None).await {
                        list.push(v)
                    }
                }
                (!list.is_empty()).then_some(Value::Array(list))
            }
        } else {
            self.mcp_dispatch(&mode, &raw, &mut headers, None).await
        };
        let mut out = match reply {
            None => empty(202),
            Some(v) if as_stream => {
                let data = match v.as_array() {
                    Some(items) => items.iter().map(frame).collect::<String>(),
                    None => frame(&v),
                };
                text(200, "text/event-stream", data)
            }
            Some(v) => json_response(200, v),
        };
        out.headers_mut().extend(headers);
        discovery::vary(out.headers_mut(), "Accept");
        if as_stream && out.status() != StatusCode::ACCEPTED {
            stream(&mut out)
        }
        out
    }

    async fn mcp_dispatch(
        self: &Arc<Self>,
        mode: &RequestMode<'_>,
        b: &Value,
        headers: &mut HeaderMap,
        progress: Option<mpsc::Sender<Value>>,
    ) -> Option<Value> {
        let observation = self
            .mcp_analytics
            .as_ref()
            .and_then(|counter| counter.begin(mode.request, b, mode.modern));
        let mut pending = false;
        let reply = self
            .mcp_message(mode, b, headers, progress, &mut pending)
            .await;
        if let (Some(mut observation), Some(value)) = (observation, reply.as_ref()) {
            observation.finish(value, pending);
        }
        reply
    }

    async fn mcp_message(
        self: &Arc<Self>,
        mode: &RequestMode<'_>,
        b: &Value,
        headers: &mut HeaderMap,
        progress: Option<mpsc::Sender<Value>>,
        pending: &mut bool,
    ) -> Option<Value> {
        let (p, sid, modern) = (
            mode.caller,
            if mode.modern { "" } else { mode.sid },
            mode.modern,
        );
        let rid = id(b);
        let params = &b["params"];
        let method = str_field(b, "method");
        if method == "notifications/cancelled" {
            let key = (
                p.id.clone(),
                sid.to_owned(),
                params["requestId"].to_string(),
            );
            let target = &params["requestId"];
            if (target.is_number() || target.is_string())
                && let Some(group) = self.mcp.active.lock().unwrap().get(&key)
                && group.len() == 1
            {
                group[0].cancel()
            }
            return None;
        }
        if b["method"].is_string() && b.get("id").is_none()
            || !b["method"].is_string()
                && b["jsonrpc"] == "2.0"
                && (b.get("result").is_some() || b.get("error").is_some())
        {
            return None;
        }
        if !b["method"].is_string() || b["jsonrpc"] != "2.0" {
            return Some(error(&rid, -32600, "Invalid Request"));
        }
        let mut output = match method {
            "initialize" if !modern => {
                let selected = self
                    .versions
                    .iter()
                    .find(|s| *s == str_field(params, "protocolVersion"))
                    .unwrap_or(&self.versions[0]);
                let Some(new_id) =
                    self.mcp
                        .start(p, selected.clone(), self.opts.mcp_session_limits)
                else {
                    return Some(error(&rid, -32000, "Maximum active sessions reached"));
                };
                set(headers, "mcp-session-id", &new_id);
                json!({"protocolVersion":selected,"serverInfo":self.info,"capabilities":self.capabilities(),"instructions":self.instructions()})
            }
            "ping" if !modern => json!({}),
            "server/discover" if modern => {
                json!({"supportedVersions":self.versions,"capabilities":self.capabilities(),"instructions":self.instructions()})
            }
            "tools/list" | "resources/list" | "prompts/list" => {
                let kind = method.split('/').next().unwrap();
                json!({(kind):self.visible(kind,p)})
            }
            "tools/call" | "prompts/get" | "resources/read" => {
                let kind = method.split('/').next().unwrap();
                let name = str_field(params, if kind == "resources" { "uri" } else { "name" });
                let selected = self.entries[kind].get(name);
                if kind == "tools" && selected.as_ref().is_some_and(|e| !p.has(&e.scopes)) {
                    self.emit(json!({"type":"tool_call","tool":name,"agent":p.name,"ok":false}));
                }
                let Some(entry) = selected.filter(|e| p.has(&e.scopes)) else {
                    return Some(error(
                        &rid,
                        -32602,
                        &format!("Unknown {}: {name}", kind.trim_end_matches('s')),
                    ));
                };
                let mut args = params
                    .get("arguments")
                    .filter(|v| !v.is_null())
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let mut call =
                    Call::new(self.clone(), mode.request.clone(), p.clone(), rid.clone());
                call.meta = params["_meta"].clone();
                call.capabilities = call.meta[CAPS].clone();
                if kind == "tools" {
                    if !args.is_object() {
                        let category = match &args {
                            Value::Array(_) => "array",
                            Value::Bool(_) => "boolean",
                            Value::String(_) => "string",
                            Value::Number(n) if n.as_f64().is_some_and(|x| x.fract() == 0.0) => {
                                "integer"
                            }
                            _ => "number",
                        };
                        return Some(error(
                            &rid,
                            -32602,
                            &format!(
                                "Invalid arguments for {name}: $: expected object, got {category}"
                            ),
                        ));
                    }
                    let mut compact = false;
                    if entry.project.is_some()
                        && let Some(mode) = args.as_object_mut().unwrap().remove("responseMode")
                    {
                        match mode.as_str() {
                            Some("compact") => compact = true,
                            Some("full") => {}
                            _ => {
                                return Some(error(
                                    &rid,
                                    -32602,
                                    "responseMode must be \"full\" or \"compact\".",
                                ));
                            }
                        }
                    }
                    let key = (p.id.clone(), sid.to_owned(), rid.to_string());
                    let token = Arc::new(call.cancellation.clone());
                    self.mcp
                        .active
                        .lock()
                        .unwrap()
                        .entry(key.clone())
                        .or_default()
                        .push(token.clone());
                    let _guard = Guard(&self.mcp, key, token.clone());
                    let parse = async {
                        if let Some(parse) = &entry.parse {
                            let parsed = parse(args).await?;
                            if !parsed.is_object() {
                                return Err(GatewayError::internal(
                                    "Input parser must return an object",
                                ));
                            }
                            Ok(parsed)
                        } else {
                            self.validate(&entry.original, &args, false)
                                .map_err(GatewayError::input)?;
                            Ok(args)
                        }
                    };
                    let parsed = tokio::select! {
                        biased;
                        _=token.cancelled()=>return None,
                        result=AssertUnwindSafe(parse).catch_unwind()=>result,
                    };
                    if !self.current_tool(&entry) {
                        return Some(error(&rid, -32602, &format!("Unknown tool: {name}")));
                    }
                    let args = match parsed {
                        Ok(Ok(v)) => v,
                        Ok(Err(e)) if e.code == Some(-32602) => {
                            return Some(error(
                                &rid,
                                -32602,
                                &format!("Invalid arguments for {name}: {}", e.message),
                            ));
                        }
                        Ok(Err(e)) => {
                            self.diagnostic("input parser", name, &e.message);
                            return Some(error(
                                &rid,
                                -32603,
                                if self.opts.expose_errors {
                                    &e.message
                                } else {
                                    "Internal error"
                                },
                            ));
                        }
                        Err(_) => {
                            self.diagnostic("input parser", name, "handler panicked");
                            return Some(error(&rid, -32603, "Internal error"));
                        }
                    };
                    call.tool = name.into();
                    let notice = if let Some(service) = &self.opts.approvals {
                        let authorize =
                            service.authorize(&call, &entry.info, &args, params, modern);
                        let response = tokio::select! {
                            biased;
                            _=token.cancelled()=>return None,
                            reply=AssertUnwindSafe(authorize).catch_unwind()=>reply,
                        };
                        if !self.current_tool(&entry) {
                            return Some(error(&rid, -32602, &format!("Unknown tool: {name}")));
                        }
                        match response {
                            Ok(Ok(value)) => value,
                            _ => Some(failure(
                                "Approval service unavailable; the call was not executed. Try again later.",
                            )),
                        }
                    } else {
                        None
                    };
                    let mut audit = CancellationAudit::new(
                        self,
                        json!({"type":"tool_call","tool":name,"agent":p.name,"ok":false}),
                    );
                    // Start the execution deadline after admission and approval.
                    let run = async {
                        if let Some(value) = notice {
                            *pending = self.mcp_analytics.is_some()
                                && value["structuredContent"]["approval"]["status"] == "pending";
                            return Ok(value);
                        }
                        let budget = Duration::from_millis(entry.timeout);
                        call.deadline = Instant::now().checked_add(budget);
                        call.progress = progress.as_ref().map(mpsc::Sender::downgrade);
                        match tokio::time::timeout(
                            budget,
                            self.evaluate(&entry, args, call, compact),
                        )
                        .await
                        {
                            Ok(value) => value,
                            Err(_) => Ok(failure(&format!(
                                "Tool timed out after {}ms",
                                entry.timeout
                            ))),
                        }
                    };
                    let mut value = tokio::select! {
                        biased;
                        _=token.cancelled()=>return None,
                        reply=AssertUnwindSafe(run).catch_unwind()=>match reply{
                            Ok(Ok(value))=>value,
                            Ok(Err(e))=>{
                                self.diagnostic("tool",name,&e.message);
                                failure(if self.opts.expose_errors {&e.message}else{"Tool failed"})
                            }
                            Err(_)=>{
                                self.diagnostic("tool",name,"handler panicked");
                                failure("Tool failed")
                            }
                        }
                    };
                    audit.finish();
                    self.emit(json!({"type":"tool_call","tool":name,"agent":p.name,"ok":value["isError"]!=true&&value.get("error").is_none()}));
                    if let Some(err) = value.get("error") {
                        return Some(json!({"jsonrpc":"2.0","id":rid,"error":err}));
                    }
                    if entry.info.get("outputSchema").is_some()
                        && value["isError"] == true
                        && let Some(data) = value
                            .as_object_mut()
                            .and_then(|v| v.remove("structuredContent"))
                    {
                        if !value["_meta"].is_object() {
                            value["_meta"] = json!({});
                        }
                        value["_meta"]["io.github.bdbrown4.agentgate/errorData"] = data;
                    }
                    value
                } else {
                    if kind == "prompts" {
                        if !args.is_object() {
                            return Some(error(&rid, -32602, "Prompt arguments must be an object"));
                        }
                        if let Some(missing) = entry.info["arguments"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .find(|item| {
                                item["required"] == true
                                    && !args[str_field(item, "name")].is_string()
                            })
                        {
                            return Some(error(
                                &rid,
                                -32602,
                                &format!(
                                    "Missing required argument for {name}: {}",
                                    str_field(missing, "name")
                                ),
                            ));
                        }
                    }
                    match AssertUnwindSafe(async { (entry.run)(args, call).await })
                        .catch_unwind()
                        .await
                    {
                        Ok(Ok(v)) => v,
                        Ok(Err(e)) => {
                            self.diagnostic(kind, name, &e.message);
                            return Some(error(
                                &rid,
                                -32603,
                                if self.opts.expose_errors {
                                    &e.message
                                } else {
                                    "Internal error"
                                },
                            ));
                        }
                        Err(_) => {
                            self.diagnostic(kind, name, "handler panicked");
                            return Some(error(&rid, -32603, "Internal error"));
                        }
                    }
                }
            }
            _ => return Some(error(&rid, -32601, &format!("Method not found: {method}"))),
        };
        if !output.is_object() {
            return Some(error(&rid, -32603, "Internal error"));
        }
        if modern {
            if output.get("resultType").is_none() {
                output["resultType"] = "complete".into()
            }
            if !output["_meta"].is_object() {
                output["_meta"] = json!({})
            }
            output["_meta"][INFO] = self.info.clone();
            match method {
                "server/discover" => {
                    output["ttlMs"] = 3600000.into();
                    output["cacheScope"] = "public".into()
                }
                "tools/list" | "resources/list" | "prompts/list" | "resources/read" => {
                    output["ttlMs"] = 60000.into();
                    output["cacheScope"] = "private".into();
                    set(headers, "cache-control", "private, no-store");
                    discovery::vary(headers, "Authorization, X-API-Key")
                }
                _ => (),
            }
        }
        Some(result(&rid, output))
    }
    fn validate(&self, schema: &Value, data: &Value, output: bool) -> Result<(), String> {
        match &self.opts.validator {
            Some(f) => f(schema, data, output),
            None => schema::validate(schema, data, output),
        }
    }
    fn current_tool(&self, entry: &Entry) -> bool {
        self.entries["tools"]
            .get(&entry.key)
            .is_some_and(|live| std::ptr::eq(live.as_ref(), entry))
    }
    async fn evaluate(
        &self,
        entry: &Entry,
        args: Value,
        call: Call,
        compact: bool,
    ) -> GatewayResult {
        let retired = || error(&call.id, -32602, &format!("Unknown tool: {}", entry.key));
        if !self.current_tool(entry) {
            return Ok(retired());
        }
        let hook_failure = |err: GatewayError| {
            self.diagnostic("tool hook", &entry.key, &err.message);
            failure(if self.opts.expose_errors {
                &err.message
            } else {
                "Hook failed"
            })
        };
        let mut value = match &self.opts.before {
            Some(run) => match run(args.clone(), call.clone()).await {
                Ok(value) => value,
                Err(err) => return Ok(hook_failure(err)),
            },
            None => Value::Null,
        };
        if !self.current_tool(entry) {
            return Ok(retired());
        }
        if value.is_null() {
            let run = entry.run.clone();
            let (input, context) = (args.clone(), call.clone());
            let cancellation = call.cancellation.clone();
            // The waiter can be dropped at any time. Keep the tool alive only
            // long enough for cancellation-aware cleanup, then drop its future.
            value = tokio::spawn(async move {
                if cancellation.is_cancelled() {
                    return Err(GatewayError::internal("Tool cancelled"));
                }
                let work = run(input, context);
                tokio::pin!(work);
                tokio::select! {
                    biased;
                    _=cancellation.cancelled()=>{
                        let _=tokio::time::timeout(Duration::from_millis(250),work).await;
                        Err(GatewayError::internal("Tool cancelled"))
                    }
                    result=&mut work=>result,
                }
            })
            .await
            .map_err(|_| GatewayError::internal("Tool handler panicked"))??;
        }
        if let Some(run) = &self.opts.after {
            let next = match run(json!({"arguments":args,"result":value}), call).await {
                Ok(value) => value,
                Err(err) => return Ok(hook_failure(err)),
            };
            if !next.is_null() {
                value = next
            }
        }
        if !value.is_object() {
            return Err(GatewayError::internal("Invalid tool result"));
        }
        if !["content", "isError", "error", "structuredContent"]
            .iter()
            .any(|k| value.get(*k).is_some())
        {
            value = json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value})
        }
        let Some(schema) = entry.info.get("outputSchema") else {
            return Ok(value);
        };
        if value["isError"] == true || value.get("error").is_some() {
            return Ok(value);
        }
        let full = if entry.project.is_some() {
            &schema["anyOf"][0]
        } else {
            schema
        };
        let invalid = |reason: &str| {
            if self.opts.validator.is_none() && reason.ends_with("exceeds the work limit") {
                eprintln!(
                    "[agentgate] tool {}: output validation exceeded its work limit",
                    entry.key
                );
                failure("Tool result withheld because output validation exceeded its work limit.")
            } else {
                failure("Tool result did not match its output schema.")
            }
        };
        if !value["structuredContent"].is_object() {
            return Ok(invalid(""));
        }
        if let Err(problem) = self.validate(full, &value["structuredContent"], true) {
            return Ok(invalid(&problem));
        }
        if compact {
            if let Some(plan) = &entry.project {
                plan.apply(&mut value["structuredContent"])
            }
            if let Err(problem) =
                self.validate(&schema["anyOf"][1], &value["structuredContent"], true)
            {
                return Ok(invalid(&problem));
            }
            value["content"] =
                json!([{"type":"text","text":value["structuredContent"].to_string()}]);
        }
        Ok(value)
    }
}

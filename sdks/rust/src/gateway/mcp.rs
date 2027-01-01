mod dispatch;
mod tool;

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
// Several callers can reuse an RPC id. A client cancellation is safe only
// when it identifies exactly one call in this principal's session.
#[derive(Clone, Eq, Hash, PartialEq)]
struct CallKey {
    principal: String,
    session: String,
    request_id: String,
}

type ActiveCalls = HashMap<CallKey, Vec<Arc<CancellationToken>>>;

/// The application may use the cloned handle to notify or disconnect active sessions.
#[derive(Clone, Default)]
pub struct McpRuntime {
    sessions: Arc<Mutex<HashMap<String, Session>>>,
    active: Arc<Mutex<ActiveCalls>>,
}

struct ActiveCall<'a> {
    runtime: &'a McpRuntime,
    key: CallKey,
    token: Arc<CancellationToken>,
}

impl Drop for ActiveCall<'_> {
    fn drop(&mut self) {
        self.token.cancel();
        let mut calls = self.runtime.active.lock().unwrap();
        if let Some(group) = calls.get_mut(&self.key) {
            group.retain(|other| !Arc::ptr_eq(other, &self.token));
            if group.is_empty() {
                calls.remove(&self.key);
            }
        }
    }
}

impl McpRuntime {
    fn track(&self, key: CallKey, cancellation: &CancellationToken) -> ActiveCall<'_> {
        let token = Arc::new(cancellation.clone());
        self.active
            .lock()
            .unwrap()
            .entry(key.clone())
            .or_default()
            .push(token.clone());
        ActiveCall {
            runtime: self,
            key,
            token,
        }
    }

    fn cancel(&self, key: &CallKey) {
        let target = {
            let calls = self.active.lock().unwrap();
            match calls.get(key).map(Vec::as_slice) {
                Some([token]) => Some(token.clone()),
                _ => None,
            }
        };
        if let Some(token) = target {
            token.cancel();
        }
    }

    fn start(&self, p: &Principal, version: String, limits: McpSessionLimits) -> Option<String> {
        let mut sessions = self.sessions.lock().unwrap();
        let calls = self.active.lock().unwrap();
        let busy: HashSet<_> = calls.keys().map(|key| key.session.as_str()).collect();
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

impl RequestMode<'_> {
    fn call_key(&self, request_id: &Value) -> CallKey {
        CallKey {
            principal: self.caller.id.clone(),
            session: if self.modern {
                String::new()
            } else {
                self.sid.to_owned()
            },
            request_id: request_id.to_string(),
        }
    }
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
                    _ = tx.closed() => (),
                    output = gateway.mcp_dispatch(&mode, &raw, &mut fields, Some(tx.clone())) => {
                        if let Some(value) = output {
                            let _ = tx.send(value).await;
                        }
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
}

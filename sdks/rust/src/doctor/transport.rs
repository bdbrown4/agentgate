use super::{
    Fault, MODERN, OptionsError, Probe, Value,
    cases::decode,
    protocol::{Channel, unpack},
    require,
};
use reqwest::{
    Client, Method, RequestBuilder,
    header::{HeaderMap, HeaderName, HeaderValue},
    redirect::Policy,
};
use std::{collections::BTreeMap, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
    time::timeout,
};
use url::Url;

pub(super) struct Local {
    child: Child,
    output: BufReader<ChildStdout>,
    per: Duration,
    bytes: usize,
    messages: usize,
    expired_probe: Option<usize>,
}

fn executable(name: &str) -> Probe<Command> {
    // Use the npm JS entry from the first Node installation on PATH. Never
    // pass arguments through a .cmd shim.
    if cfg!(windows) && (name.eq_ignore_ascii_case("npx") || name.eq_ignore_ascii_case("npx.cmd")) {
        let path = std::env::var_os("PATH").ok_or(Fault::Transport)?;
        for dir in std::env::split_paths(&path).filter(|d| d.is_absolute()) {
            let node = dir.join("node.exe");
            if node.is_file() {
                let entry = dir.join("node_modules/npm/bin/npx-cli.js");
                require(entry.is_file())?;
                let mut cmd = Command::new(node);
                cmd.arg(entry);
                return Ok(cmd);
            }
        }
        return Err(Fault::Transport);
    }
    Ok(Command::new(name))
}

impl Local {
    pub fn launch(args: &[String], env: &[String], per: Duration) -> Probe<Self> {
        let mut cmd = executable(&args[0])?;
        cmd.args(&args[1..])
            .env_clear()
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let keep: &[&str] = if cfg!(windows) {
            &[
                "APPDATA",
                "COMSPEC",
                "HOMEDRIVE",
                "HOMEPATH",
                "LOCALAPPDATA",
                "PATH",
                "PATHEXT",
                "PROGRAMFILES",
                "SYSTEMROOT",
                "TEMP",
                "TMP",
                "USERPROFILE",
                "WINDIR",
            ]
        } else {
            &["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER"]
        };
        for key in keep.iter().copied().chain(env.iter().map(String::as_str)) {
            if let Some(v) = std::env::var_os(key)
                && !v.as_encoded_bytes().starts_with(b"()")
            {
                cmd.env(key, v);
            }
        }
        let mut child = cmd.spawn().map_err(|_| Fault::Transport)?;
        let output = BufReader::new(child.stdout.take().ok_or(Fault::Transport)?);
        Ok(Self {
            child,
            output,
            per,
            bytes: 0,
            messages: 0,
            expired_probe: None,
        })
    }
    pub async fn close(&mut self) {
        self.child.stdin.take();
        if timeout(Duration::from_millis(400), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.start_kill();
            let _ = timeout(Duration::from_secs(2), self.child.wait()).await;
        }
    }
    async fn send(&mut self, message: &Value) -> Probe<()> {
        let mut data = serde_json::to_vec(message).map_err(|_| Fault::Protocol)?;
        data.push(b'\n');
        let input = self.child.stdin.as_mut().ok_or(Fault::Transport)?;
        input.write_all(&data).await.map_err(|_| Fault::Transport)?;
        input.flush().await.map_err(|_| Fault::Transport)
    }
    async fn next(&mut self) -> Probe<Value> {
        let mut line = vec![];
        self.messages += 1;
        require(self.messages <= 2048)?;
        loop {
            let data = self.output.fill_buf().await.map_err(|_| Fault::Transport)?;
            if data.is_empty() {
                return Err(Fault::Transport);
            }
            let end = data.iter().position(|b| *b == b'\n');
            let len = end.map_or(data.len(), |n| n + 1);
            self.bytes += len;
            require(line.len() + len <= 1 << 20 && self.bytes <= 8 << 20)?;
            line.extend_from_slice(&data[..len]);
            self.output.consume(len);
            if end.is_some() {
                return decode(&line);
            }
        }
    }
}

impl Channel for Local {
    async fn exchange(&mut self, message: Value, id: Option<usize>, version: &str) -> Probe<Value> {
        let discovering = message["method"] == "server/discover";
        timeout(self.per, async {
            self.send(&message).await?;
            let Some(id) = id else { return Ok(Value::Null) };
            loop {
                let msg = self.next().await?;
                require(msg["jsonrpc"] == "2.0")?;
                if let Some(method) = msg.get("method") {
                    require(
                        method.as_str().is_some_and(|s| !s.is_empty())
                            && msg.get("params").is_none_or(Value::is_object)
                            && msg.get("result").is_none()
                            && msg.get("error").is_none(),
                    )?;
                    let Some(peer_id) = msg.get("id") else {
                        continue;
                    };
                    require(
                        !discovering
                            && version != MODERN
                            && (peer_id
                                .as_str()
                                .is_some_and(|s| s.encode_utf16().count() <= 256)
                                || peer_id.as_f64().is_some_and(|n| {
                                    n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0
                                })),
                    )?;
                    let mut reply = serde_json::json!({"jsonrpc":"2.0","id":peer_id});
                    if method == "ping" {
                        reply["result"] = serde_json::json!({});
                    } else {
                        reply["error"] =
                            serde_json::json!({"code":-32601,"message":"Method not found"});
                    }
                    self.send(&reply).await?;
                    continue;
                }
                // The single outstanding request may be preceded by one
                // late reply to a timed-out discovery probe.
                let response_id = msg["id"].as_f64().ok_or(Fault::Protocol)?;
                if self
                    .expired_probe
                    .is_some_and(|probe| probe as f64 == response_id)
                {
                    self.expired_probe = None;
                    continue;
                }
                require(response_id == id as f64)?;
                if let Some(err) = msg.get("error") {
                    let code = err["code"].as_f64().ok_or(Fault::Protocol)?;
                    require(
                        msg.get("result").is_none()
                            && err["message"].is_string()
                            && code.abs() <= 9_007_199_254_740_991.0
                            && code.fract() == 0.0,
                    )?;
                    if discovering && code != -32022.0 {
                        return Err(Fault::Legacy);
                    }
                }
                return unpack(&msg, id)?.ok_or(Fault::Protocol);
            }
        })
        .await
        .map_err(|_| {
            if discovering {
                self.expired_probe = id;
            }
            Fault::Timeout
        })?
    }
}

pub(super) fn resolve(base: Option<&Url>, s: &str) -> Option<Url> {
    if s.is_empty()
        || s.len() > 4096
        || s.chars()
            .any(|c| matches!(c, '?' | '#' | '\\') || c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let url = Url::options().base_url(base).parse(s).ok()?;
    if !matches!(url.scheme(), "https" | "http")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(url)
}

#[derive(Default)]
pub(super) struct Page {
    pub status: u16,
    pub media: String,
    pub headers: HeaderMap,
    pub body: String,
}
impl Page {
    pub fn header(&self, name: &str) -> &str {
        self.headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
    }
    pub fn document(&self) -> Value {
        if self.status != 200
            || !(self.media == "application/json" || self.media.ends_with("+json"))
        {
            return Value::Null;
        }
        decode(self.body.as_bytes())
            .ok()
            .filter(Value::is_object)
            .unwrap_or_default()
    }
}

#[derive(Default)]
struct Events {
    cr: bool,
    line: Vec<u8>,
    data: Vec<u8>,
}
impl Events {
    fn accept(&mut self, bytes: &[u8], id: usize) -> Probe<Option<String>> {
        for &b in bytes {
            if self.cr && b == b'\n' {
                self.cr = false;
                continue;
            }
            self.cr = b == b'\r';
            if !self.cr && b != b'\n' {
                self.line.push(b);
                continue;
            }
            if self.line.is_empty() && !self.data.is_empty() {
                if !self.data.trim_ascii().is_empty() && unpack(&decode(&self.data)?, id)?.is_some()
                {
                    return Ok(Some(
                        String::from_utf8(std::mem::take(&mut self.data))
                            .map_err(|_| Fault::Protocol)?,
                    ));
                }
                self.data.clear();
            }
            if let Some(d) = self.line.strip_prefix(b"data:") {
                self.data
                    .extend_from_slice(d.strip_prefix(b" ").unwrap_or(d));
                self.data.push(b'\n');
            }
            self.line.clear();
        }
        Ok(None)
    }
}

pub(super) struct Http {
    pub base: Url,
    pub cross_origin: bool,
    pub origin_violation: std::sync::atomic::AtomicBool,
    pub max_redirects: usize,
    pub max_bytes: usize,
    per: Duration,
    pub endpoint: Option<Url>,
    pub denied: u16,
    headers: HeaderMap,
    client: Client,
    pub(super) session: Option<String>,
    pub(super) contract: Option<super::baseline::Evidence>,
}

impl Http {
    pub fn new(
        base: Url,
        per: Duration,
        auth: &BTreeMap<String, String>,
    ) -> Result<Self, OptionsError> {
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(per)
            .build()
            .map_err(|_| OptionsError)?;
        let mut headers = HeaderMap::new();
        for (k, v) in auth {
            let key = HeaderName::from_bytes(k.as_bytes()).map_err(|_| OptionsError)?;
            if !matches!(key.as_str(), "authorization" | "x-api-key")
                || headers.contains_key(&key)
                || v.trim().is_empty()
            {
                return Err(OptionsError);
            }
            let mut value = HeaderValue::from_str(v).map_err(|_| OptionsError)?;
            value.set_sensitive(true);
            headers.insert(key, value);
        }
        Ok(Self {
            base,
            endpoint: None,
            per,
            cross_origin: false,
            origin_violation: std::sync::atomic::AtomicBool::new(false),
            max_redirects: 0,
            max_bytes: 524288,
            denied: 0,
            headers,
            client,
            session: None,
            contract: None,
        })
    }
    async fn request(
        &self,
        method: Method,
        target: &Url,
        anonymous: bool,
        registry: bool,
    ) -> Probe<RequestBuilder> {
        require(
            self.base.origin() == target.origin()
                || self.cross_origin
                || anonymous
                    && registry
                    && method == Method::GET
                    && target.origin().ascii_serialization()
                        == "https://registry.modelcontextprotocol.io",
        )?;
        let anonymous = anonymous
            || self.contract.as_ref().is_some_and(|c| {
                !(method == Method::POST && c.pin.as_ref() == Some(target)
                    || method == Method::GET && c.card == target.as_str())
            });
        let remote = self.base.origin() != target.origin();
        let public;
        let client = if remote {
            public = crate::public_https::client(target, self.per)
                .await
                .ok_or(Fault::Protocol)?;
            &public
        } else {
            &self.client
        };
        let req = client
            .request(method, target.clone())
            .header("Accept-Encoding", "identity");
        Ok(if anonymous || remote {
            req
        } else {
            req.headers(self.headers.clone())
        })
    }
    async fn read(&self, request: RequestBuilder, head: bool, id: Option<usize>) -> Probe<Page> {
        let mut response = request.send().await.map_err(|e| {
            if e.is_timeout() {
                Fault::Timeout
            } else {
                Fault::Transport
            }
        })?;
        let mut page = Page {
            status: response.status().as_u16(),
            headers: response.headers().clone(),
            ..Default::default()
        };
        page.media = page
            .header("content-type")
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_lowercase();
        let html_error = id.is_none() && page.media.contains("html") && page.status >= 400;
        if head || (page.status != 200 && !html_error) {
            return Ok(page);
        }
        let sse = id.filter(|_| page.media == "text/event-stream");
        let mut events = Events::default();
        let mut raw = vec![];
        let mut size = 0;
        while let Some(chunk) = response.chunk().await.map_err(|_| Fault::Transport)? {
            size += chunk.len();
            require(size <= self.max_bytes)?;
            if let Some(id) = sse {
                if let Some(frame) = events.accept(&chunk, id)? {
                    page.body = frame;
                    return Ok(page);
                }
            } else {
                raw.extend_from_slice(&chunk)
            }
        }
        require(sse.is_none())?;
        page.body = String::from_utf8(raw).map_err(|_| Fault::Protocol)?;
        Ok(page)
    }
    pub fn resolve(&self, s: &str) -> Option<Url> {
        resolve(Some(&self.base), s)
    }
    pub async fn page(
        &self,
        reference: &str,
        anonymous: bool,
        head: bool,
        accept: Option<&str>,
        origin: Option<&str>,
    ) -> Page {
        let Some(mut target) = self.resolve(reference) else {
            return Page::default();
        };
        let mut anonymous = anonymous;
        let limit = if target.path() == "/.well-known/ucp" {
            0
        } else {
            self.max_redirects
        };
        for i in 0..=limit {
            anonymous |= target.origin() != self.base.origin();
            let Ok(mut req) = self
                .request(
                    if head { Method::HEAD } else { Method::GET },
                    &target,
                    anonymous,
                    false,
                )
                .await
            else {
                return Page::default();
            };
            if let Some(v) = accept {
                req = req.header("Accept", v);
            }
            if let Some(v) = origin {
                req = req.header("Origin", v);
            }
            let page = self.read(req, head, None).await.unwrap_or_default();
            if !(300..400).contains(&page.status)
                || i == limit
                || page.header("location").is_empty()
            {
                return page;
            }
            let Some(next) = resolve(Some(&target), page.header("location")) else {
                return Page::default();
            };
            if next.origin() != self.base.origin() && !self.cross_origin {
                self.origin_violation
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                return Page::default();
            }
            target = next;
        }
        Page::default()
    }
    pub async fn get(&self, reference: &str, anonymous: bool) -> Page {
        self.page(reference, anonymous, false, None, None).await
    }
    pub async fn registry(&self, name: &str) -> Probe<Value> {
        let mut url = Url::parse("https://registry.modelcontextprotocol.io/v0.1/servers/")
            .map_err(|_| Fault::Protocol)?;
        url.path_segments_mut()
            .map_err(|_| Fault::Protocol)?
            .pop_if_empty()
            .push(name)
            .push("versions")
            .push("latest");
        let request = self.request(Method::GET, &url, true, true).await?;
        Ok(self.read(request, false, None).await?.document())
    }
}
impl Channel for Http {
    fn session(&self) -> bool {
        self.session.is_some()
    }
    async fn exchange(&mut self, message: Value, id: Option<usize>, version: &str) -> Probe<Value> {
        let method = message["method"].as_str().ok_or(Fault::Protocol)?;
        require(matches!(
            method,
            "server/discover" | "initialize" | "notifications/initialized" | "tools/list"
        ))?;
        if let Some(c) = &mut self.contract
            && c.pin.is_some()
            && c.pin != self.endpoint
        {
            c.blocked = Some("MCP endpoint changed");
            return Err(Fault::Protocol);
        }
        let mut target = self.endpoint.clone().ok_or(Fault::Protocol)?;
        let mut anonymous = false;
        let mut hops = 0;
        let response = loop {
            anonymous |= target.origin() != self.base.origin();
            let mut req = self
                .request(Method::POST, &target, anonymous, false)
                .await?
                .header("Accept", "application/json, text/event-stream")
                .json(&message);
            if method == "server/discover" || version == MODERN {
                req = req
                    .header("Mcp-Protocol-Version", MODERN)
                    .header("Mcp-Method", method)
            } else if !version.is_empty() {
                req = req.header("Mcp-Protocol-Version", version)
            }
            if let Some(id) = &self.session {
                req = req.header("Mcp-Session-Id", id)
            }
            let page = self.read(req, id.is_none(), id).await?;
            if !(300..400).contains(&page.status)
                || hops >= self.max_redirects
                || page.header("location").is_empty()
            {
                break page;
            }
            let next = resolve(Some(&target), page.header("location")).ok_or(Fault::Protocol)?;
            require(next.origin() == target.origin() || self.session.is_none())?;
            target = next;
            hops += 1;
        };
        if let Some(c) = &mut self.contract
            && (300..400).contains(&response.status)
        {
            c.blocked = Some("MCP endpoint redirected");
            return Err(Fault::Protocol);
        }
        if matches!(response.status, 401 | 403) {
            self.denied = response.status;
            return Err(Fault::Protocol);
        }
        if method == "server/discover"
            && matches!(response.status, 400 | 404 | 405 | 406 | 415 | 422)
        {
            return Err(Fault::Legacy);
        }
        let Some(id) = id else {
            require((200..300).contains(&response.status))?;
            return Ok(Value::Null);
        };
        require(
            response.status == 200
                && matches!(
                    response.media.as_str(),
                    "application/json" | "text/event-stream"
                ),
        )?;
        let result = unpack(&decode(response.body.as_bytes())?, id)?.ok_or(Fault::Protocol)?;
        if let Some(c) = &mut self.contract
            && matches!(method, "initialize" | "server/discover")
        {
            c.info = result.clone();
        }
        if method == "initialize" && response.headers.contains_key("mcp-session-id") {
            let session = response.header("mcp-session-id");
            require(
                response.headers.get_all("mcp-session-id").iter().count() == 1
                    && (1..=2048).contains(&session.len())
                    && session.bytes().all(|b| b.is_ascii_graphic()),
            )?;
            self.session = Some(session.into());
        }
        Ok(result)
    }
}

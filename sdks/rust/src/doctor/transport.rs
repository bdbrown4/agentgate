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
    process::{ChildStdin, ChildStdout, Command},
    time::timeout,
};
use url::Url;

pub(super) struct Local {
    #[cfg(windows)]
    child: Box<dyn process_wrap::tokio::ChildWrapper>,
    #[cfg(not(windows))]
    child: tokio::process::Child,
    input: Option<ChildStdin>,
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
        #[cfg(windows)]
        let (child, input, output) = {
            use process_wrap::tokio::{CommandWrap, JobObject, KillOnDrop};
            // JobObject starts the trusted command suspended, assigns it to our
            // private job, and resumes only after assignment. This also covers
            // grandchildren started by npx or another wrapper. The job handle
            // owns its tree even if the direct child exits or the future drops.
            let mut child = CommandWrap::from(cmd)
                .wrap(KillOnDrop)
                .wrap(JobObject)
                .spawn()
                .map_err(|_| Fault::Transport)?;
            let input = child.stdin().take();
            let output = child.stdout().take();
            (child, input, output)
        };
        #[cfg(not(windows))]
        let (child, input, output) = {
            let mut child = cmd.spawn().map_err(|_| Fault::Transport)?;
            let input = child.stdin.take();
            let output = child.stdout.take();
            (child, input, output)
        };
        let output = BufReader::new(output.ok_or(Fault::Transport)?);
        Ok(Self {
            child,
            input,
            output,
            per,
            bytes: 0,
            messages: 0,
            expired_probe: None,
        })
    }
    pub async fn close(&mut self) {
        self.input.take();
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
        let input = self.input.as_mut().ok_or(Fault::Transport)?;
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
            .any(|c| c == '\\' || c.is_control() || c.is_whitespace())
        || base.is_none() && s.contains(['?', '#'])
    {
        return None;
    }
    let mut url = Url::options().base_url(base).parse(s).ok()?;
    url.set_fragment(None);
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
    /// Effective address of the representation after following redirects.
    pub url: Option<Url>,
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
    // An anonymous probe may follow redirects, but subsequent MCP requests
    // start at the selected endpoint. Never carry a foreign issuer's ID there.
    fn session_header(&self, endpoint: &Url) -> Probe<Option<&str>> {
        if !self.headers.contains_key("mcp-session-id") {
            return Ok(None);
        }
        let session = self.header("mcp-session-id");
        require(
            self.url
                .as_ref()
                .is_some_and(|url| url.origin() == endpoint.origin())
                && self.headers.get_all("mcp-session-id").iter().count() == 1
                && (1..=2048).contains(&session.len())
                && session.bytes().all(|b| b.is_ascii_graphic()),
        )?;
        Ok(Some(session))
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
    skip: bool,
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
            if self.line.is_empty() {
                if !self.skip
                    && !self.data.trim_ascii().is_empty()
                    && unpack(&decode(&self.data)?, id)?.is_some()
                {
                    return Ok(Some(
                        String::from_utf8(std::mem::take(&mut self.data))
                            .map_err(|_| Fault::Protocol)?,
                    ));
                }
                self.data.clear();
                self.skip = false;
            }
            if let Some(kind) = self.line.strip_prefix(b"event:") {
                self.skip = !matches!(kind.trim_ascii(), b"" | b"message");
            } else if self.line == b"event" {
                self.skip = false;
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
            .header("User-Agent", crate::http_body::USER_AGENT)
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
            url: Some(response.url().clone()),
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
        let mut reader =
            crate::http_body::Reader::new(&page.headers, self.max_bytes).ok_or(Fault::Protocol)?;
        loop {
            let data = response.chunk().await.map_err(|_| Fault::Transport)?;
            let chunk = reader.feed(data.as_deref()).ok_or(Fault::Protocol)?;
            if let Some(id) = sse {
                if let Some(frame) = events.accept(&chunk, id)? {
                    page.body = frame;
                    return Ok(page);
                }
            } else {
                raw.extend_from_slice(&chunk)
            }
            if data.is_none() {
                break;
            }
        }
        require(sse.is_none())?;
        page.body =
            crate::http_body::text(&page.headers, raw, self.max_bytes).ok_or(Fault::Protocol)?;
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
        let endpoint = self.endpoint.as_ref().ok_or(Fault::Protocol)?;
        let mut target = endpoint.clone();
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
        if method == "server/discover" && response.status >= 400 {
            return Err(Fault::Legacy);
        }
        let session = response.session_header(endpoint)?;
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
        if method == "initialize" {
            self.session = session.map(str::to_owned);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sessions_must_come_from_the_selected_mcp_origin() {
        let endpoint = Url::parse("https://mcp.example/mcp").unwrap();
        let mut reply = Page {
            url: Some(Url::parse("https://mcp.example:443/rpc").unwrap()),
            ..Default::default()
        };
        reply
            .headers
            .insert("mcp-session-id", HeaderValue::from_static("fixture"));
        assert_eq!(reply.session_header(&endpoint).unwrap(), Some("fixture"));
        for other in [
            "https://catalog.example/rpc",
            "https://mcp.example:8443/rpc",
            "http://mcp.example/rpc",
        ] {
            reply.url = Some(Url::parse(other).unwrap());
            assert!(reply.session_header(&endpoint).is_err());
        }
        reply.url = None;
        assert!(reply.session_header(&endpoint).is_err());
        reply.url = Some(endpoint.clone());
        reply
            .headers
            .append("mcp-session-id", HeaderValue::from_static("second"));
        assert!(reply.session_header(&endpoint).is_err());
        reply.headers.clear();
        reply.url = Some(Url::parse("https://catalog.example/rpc").unwrap());
        assert!(reply.session_header(&endpoint).unwrap().is_none());
    }

    #[test]
    fn sse_ignores_non_message_events_even_if_the_payload_is_not_json() {
        let mut stream = Events::default();
        let data=b"event: status\r\ndata: waiting\r\n\r\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n\n";
        let mut found = None;
        for byte in data {
            found = found.or(stream.accept(&[*byte], 1).unwrap());
        }
        assert_eq!(
            found.unwrap().trim(),
            r#"{"jsonrpc":"2.0","id":1,"result":{}}"#
        );
        assert!(super::super::cases::schema(
            &serde_json::json!({"properties":{"filter":{"enum":[]}}}),
            false
        ));
        assert!(!super::super::cases::schema(
            &serde_json::json!({"enum":false}),
            false
        ));
    }
}

#[cfg(all(test, windows))]
mod process_tests {
    use super::*;
    use std::io::Read;
    use tokio::{io::AsyncReadExt, net::TcpListener};

    // Re-launch only this test executable with a local sentinel. The wrapper
    // exits on stdin EOF, leaving a process that still owns inherited pipes.
    // If teardown regresses the descendant self-terminates after five seconds.
    #[tokio::test]
    async fn wrapper_and_owned_descendants_exit_together() {
        let me = std::env::current_exe()
            .unwrap()
            .into_os_string()
            .into_string()
            .unwrap();
        let args = |role: &str, port: u16| {
            vec![
                me.clone(),
                "doctor::transport::process_tests::wrapper_and_owned_descendants_exit_together"
                    .into(),
                "--exact".into(),
                "--skip".into(),
                format!("fixture-{role}-{port}"),
            ]
        };
        let arg = std::env::args().find_map(|arg| arg.strip_prefix("fixture-").map(str::to_owned));
        if let Some(marker) = arg {
            let (role, port) = marker.split_once('-').unwrap();
            let port = port.parse::<u16>().unwrap();
            if role == "child" {
                let _signal = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
                std::thread::sleep(Duration::from_secs(5));
                return;
            }
            assert_eq!(role, "wrapper");
            let mut child = std::process::Command::new(&me)
                .args(&args("child", port)[1..])
                .spawn()
                .unwrap();
            std::io::stdin().read_exact(&mut [0u8; 1]).unwrap_err();
            assert!(child.try_wait().unwrap().is_none());
            return;
        }
        for explicit_close in [true, false] {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let mut process = Local::launch(
                &args("wrapper", listener.local_addr().unwrap().port()),
                &[],
                Duration::from_secs(3),
            )
            .unwrap();
            let (mut signal, _) = timeout(Duration::from_secs(3), listener.accept())
                .await
                .unwrap()
                .unwrap();
            if explicit_close {
                process.close().await;
            }
            drop(process);
            let closed = timeout(Duration::from_secs(2), signal.read(&mut [0u8; 1]))
                .await
                .expect("descendant survived the Doctor job");
            assert!(closed.is_err() || closed.unwrap() == 0);
        }
    }
}

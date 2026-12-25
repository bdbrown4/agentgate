use super::*;
use tokio::time::timeout;

const MAX_BYTES: usize = 4 << 20;
type Exchange = GatewayResult<(Value, HeaderMap)>;

struct Observation<'a> {
    peer: &'a Peer,
    operation: &'a str,
    outcome: &'static str,
    start: Instant,
    deadline: Option<Instant>,
}
impl Drop for Observation<'_> {
    fn drop(&mut self) {
        if self.outcome == "cancelled" && self.deadline.is_some_and(|at| Instant::now() >= at) {
            self.outcome = "timeout"
        }
        self.peer.observe(self.operation, self.outcome, self.start)
    }
}
fn blocked() -> GatewayError {
    GatewayError::internal("Federation destination blocked")
}
fn unauthorized(c: &FederationControls) -> bool {
    c.check.is_none() && c.enabled.is_none()
}
async fn permitted(c: &FederationControls) -> bool {
    if let Some(test) = &c.check {
        matches!(
            AssertUnwindSafe(async { test().await })
                .catch_unwind()
                .await,
            Ok(Ok(true))
        )
    } else {
        c.enabled.unwrap_or(true)
    }
}
pub(super) async fn start(sources: &Peers) -> bool {
    let c = &sources[0].controls;
    if unauthorized(c) {
        return true;
    }
    let start = Instant::now();
    let limit = sources
        .iter()
        .fold(Duration::from_secs(10), |v, s| v.min(s.limit));
    let outcome = match timeout(limit, permitted(c)).await {
        Ok(true) => "allowed",
        Ok(false) => "blocked",
        Err(_) => "timeout",
    };
    for s in sources {
        s.switched(outcome);
        if outcome != "allowed" {
            s.observe("startup", outcome, start)
        }
    }
    outcome == "allowed"
}

// Some upstreams truncate text between UTF-16 code units. Salvage those
// replies without touching escaped backslashes, valid pairs, object keys,
// invalid syntax or any bytes outside JSON strings.
fn repair_surrogates(data: &[u8]) -> Option<Vec<u8>> {
    fn unit(b: &[u8]) -> Option<u16> {
        let hex = b.strip_prefix(b"\\u")?.get(..4)?;
        if !hex.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        u16::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()
    }
    let mut repaired = data.to_vec();
    let (mut pos, mut inside, mut changed, mut any) = (0, false, false, false);
    while pos < data.len() {
        if data[pos] == b'"' {
            if inside && changed && data[pos + 1..].trim_ascii_start().first() == Some(&b':') {
                return None;
            }
            inside = !inside;
            changed = false;
            pos += 1;
        } else if inside && data[pos] == b'\\' {
            if let Some(code) = unit(&data[pos..]) {
                if (0xd800..=0xdbff).contains(&code)
                    && unit(&data[pos + 6..])
                        .is_some_and(|second| (0xdc00..=0xdfff).contains(&second))
                {
                    pos += 12;
                    continue;
                }
                if (0xd800..=0xdfff).contains(&code) {
                    repaired[pos + 2..pos + 6].copy_from_slice(b"fffd");
                    changed = true;
                    any = true;
                }
                pos += 6;
            } else {
                pos += 2;
            }
        } else {
            pos += 1;
        }
    }
    any.then_some(repaired)
}

fn read_json(data: &[u8], id: Option<&str>, sse: bool) -> GatewayResult<Option<Value>> {
    let bytes = data.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(data);
    let mut doc: Value = match serde_json::from_slice(bytes) {
        Ok(value) => value,
        Err(_) => serde_json::from_slice(&repair_surrogates(bytes).ok_or_else(invalid)?)
            .map_err(|_| invalid())?,
    };
    if let Some(expected) = id {
        if sse && doc["id"] != expected {
            return Ok(None);
        }
        check(
            doc["jsonrpc"] == "2.0"
                && doc["id"] == expected
                && doc.get("error").is_none()
                && doc.get("result").is_some(),
        )?;
        return Ok(Some(doc["result"].take()));
    }
    Ok(Some(doc))
}

#[derive(Default)]
struct Frames {
    line: Vec<u8>,
    skip: bool,
    data: Vec<u8>,
    cr: bool,
}
impl Frames {
    fn feed(&mut self, bytes: &[u8], id: Option<&str>) -> GatewayResult<Option<Value>> {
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
            std::str::from_utf8(&self.line).map_err(|_| invalid())?;
            if self.line.is_empty() {
                if !self.skip
                    && self.data.len() > 1
                    && let Some(doc) = read_json(&self.data, id, true)?
                {
                    return Ok(Some(doc));
                }
                self.data.clear();
                self.skip = false;
            } else if let Some(kind) = self.line.strip_prefix(b"event:") {
                self.skip = !matches!(kind.trim_ascii(), b"" | b"message");
            } else if self.line == b"event" {
                self.skip = false;
            } else if let Some(text) = self.line.strip_prefix(b"data:") {
                self.data
                    .extend_from_slice(text.strip_prefix(b" ").unwrap_or(text));
                self.data.push(b'\n');
            } else if self.line == b"data" {
                self.data.push(b'\n')
            }
            self.line.clear()
        }
        Ok(None)
    }
}
async fn read(mut res: reqwest::Response, id: Option<&str>) -> GatewayResult {
    let mime = header(res.headers(), "content-type")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let sse = id.is_some() && mime == "text/event-stream";
    check(
        (sse || mime == "application/json" || mime.ends_with("+json"))
            && res.content_length().is_none_or(|n| n <= MAX_BYTES as u64),
    )?;
    let mut reader = crate::http_body::Reader::new(res.headers(), MAX_BYTES).ok_or_else(invalid)?;
    let mut data = vec![];
    let mut frames = Frames::default();
    loop {
        let chunk = res.chunk().await.map_err(|_| invalid())?;
        let part = reader.feed(chunk.as_deref()).ok_or_else(invalid)?;
        if sse {
            if let Some(value) = frames.feed(&part, id)? {
                return Ok(value);
            }
        } else {
            data.extend_from_slice(&part)
        }
        if chunk.is_none() {
            break;
        }
    }
    if sse {
        frames.feed(b"\n\n", id)?.ok_or_else(invalid)
    } else {
        read_json(&data, id, false)?.ok_or_else(invalid)
    }
}

impl Peer {
    fn switched(&self, outcome: &str) {
        self.update(json!({"lastSwitch":{"outcome":outcome,"at":audit_time()}}))
    }
    fn observe(&self, op: &str, outcome: &str, start: Instant) {
        let duration = start.elapsed().as_millis() as u64;
        if op != "startup" {
            self.update(json!({"lastExchange":{"operation":op,"outcome":outcome,"durationMs":duration,"at":audit_time()}}))
        }
        if let Some(sink) = self.controls.on_event.clone() {
            let event = json!({"protocol":self.protocol,"namespace":self.namespace,"operation":op,"outcome":outcome,"durationMs":duration});
            tokio::task::spawn_blocking(move || {
                let _ = std::panic::catch_unwind(AssertUnwindSafe(|| sink(event)));
            });
        }
    }
    async fn authorize(&self) -> GatewayResult<()> {
        if !unauthorized(&self.controls) {
            let allow = permitted(&self.controls).await;
            self.switched(if allow { "allowed" } else { "blocked" });
            if !allow {
                return Err(blocked());
            }
        }
        Ok(())
    }
    async fn dispatch(&self, op: &str, params: Value, headers: &HeaderMap) -> Exchange {
        let (method, url) = match op {
            "card" => (Method::GET, self.card.clone().ok_or_else(invalid)?),
            "close" => (Method::DELETE, self.url.clone()),
            _ => (Method::POST, self.url.clone()),
        };
        let mut req = reqwest::Request::new(method.clone(), url);
        if let Some(service) = &self.source.headers {
            self.authorize().await?;
            let mut supplied = service().await?;
            for key in [
                "host",
                "connection",
                "content-length",
                "transfer-encoding",
                "cookie",
                "proxy-authorization",
                "mcp-session-id",
                "mcp-method",
                "mcp-name",
                "mcp-protocol-version",
                "a2a-version",
            ] {
                supplied.remove(key);
            }
            let reserved = supplied
                .keys()
                .filter(|k| k.as_str().starts_with("mcp-param-"))
                .cloned()
                .collect::<Vec<_>>();
            for key in reserved {
                supplied.remove(key);
            }
            *req.headers_mut() = supplied;
        }
        let mut id = None;
        if method == Method::POST {
            let mut msg = json!({"jsonrpc":"2.0","method":op,"params":params});
            if op != "notifications/initialized" {
                id = Some(uuid());
                msg["id"] = json!(id)
            }
            *req.body_mut() = Some(reqwest::Body::from(msg.to_string()));
            set(
                req.headers_mut(),
                "accept",
                "application/json, text/event-stream",
            );
            set(req.headers_mut(), "content-type", "application/json");
        } else if method == Method::GET {
            set(req.headers_mut(), "accept", "application/json")
        }
        req.headers_mut().extend(headers.clone());
        req.headers_mut()
            .entry("user-agent")
            .or_insert(HeaderValue::from_static(crate::http_body::USER_AGENT));
        self.authorize().await?;
        let response = if let Some(send) = &self.source.transport {
            send(req).await?
        } else {
            let client = if self.controls.allowed_origins.is_some() {
                crate::public_https::client(req.url(), self.limit)
                    .await
                    .ok_or_else(blocked)?
            } else {
                Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .map_err(|_| invalid())?
            };
            client.execute(req).await.map_err(|_| invalid())?
        };
        check(
            response.status().is_success()
                || op == "close" && matches!(response.status().as_u16(), 404 | 405),
        )?;
        let headers = response.headers().clone();
        let result = if matches!(op, "notifications/initialized" | "close") {
            Value::Null
        } else {
            read(response, id.as_deref()).await?
        };
        Ok((result, headers))
    }
    pub(super) async fn exchange(
        &self,
        op: &str,
        params: Value,
        headers: &HeaderMap,
        deadline: Option<Instant>,
    ) -> Exchange {
        let mut event = Observation {
            peer: self,
            operation: op,
            start: Instant::now(),
            outcome: "cancelled",
            deadline,
        };
        let limit = if op == "close" {
            self.limit.min(Duration::from_millis(1500))
        } else {
            self.limit
        };
        match timeout(
            limit,
            AssertUnwindSafe(self.dispatch(op, params, headers)).catch_unwind(),
        )
        .await
        {
            Ok(Ok(Ok(reply))) => {
                event.outcome = "ok";
                return Ok(reply);
            }
            Err(_) => event.outcome = "timeout",
            Ok(Ok(Err(e))) if e.message == blocked().message => event.outcome = "blocked",
            _ => event.outcome = "failed",
        }
        Err(GatewayError::internal(format!(
            "Federation request failed for {}",
            self.namespace
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncated_utf16_is_repaired_only_in_string_values() {
        let raw = br#"{"jsonrpc":"2.0","id":"request","result":{"body":"\ud83d\ude01 \ud83d <\udc00> \\udc00","parts":[{"text":"test\ud83d"}]}}"#;
        let reply = read_json(raw, Some("request"), false).unwrap().unwrap();
        assert_eq!(reply["body"], "😁 � <�> \\udc00");
        assert_eq!(reply["parts"][0]["text"], "test�");
        for malformed in [
            br#"{"\ud83d":"name"}"#.as_slice(),
            br#"{"id":"\ud83d\uxxxx"}"#,
            br#"{broken:"\ud83d"}"#,
        ] {
            assert!(read_json(malformed, None, false).is_err());
        }
    }

    #[tokio::test]
    async fn optional_session_close_reports_real_failures_and_respects_service_identity() {
        for (code, outcome, custom) in [
            (404, "ok", false),
            (405, "ok", true),
            (403, "failed", false),
        ] {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let endpoint = Url::parse("https://peer.example/mcp").unwrap();
            let mut source = FederationSource::default();
            if custom {
                source.headers = Some(Arc::new(|| {
                    Box::pin(async {
                        let mut fields = HeaderMap::new();
                        fields.insert("user-agent", HeaderValue::from_static("example/1"));
                        fields.insert("mcp-param-region", HeaderValue::from_static("service"));
                        Ok(fields)
                    })
                }))
            }
            source.transport = Some(Arc::new(move |r| {
                Box::pin(async move {
                    assert_eq!(r.method(), "DELETE");
                    assert_eq!(
                        r.headers()["user-agent"],
                        if custom {
                            "example/1"
                        } else {
                            crate::http_body::USER_AGENT
                        }
                    );
                    assert!(!r.headers().contains_key("mcp-param-region"));
                    Ok(axum::http::Response::builder()
                        .status(code)
                        .body(String::new())
                        .unwrap()
                        .into())
                })
            }));
            let peer = Peer {
                source,
                controls: FederationControls {
                    on_event: Some(Arc::new(move |e| {
                        let _ = tx.send(e);
                    })),
                    ..Default::default()
                },
                namespace: "demo".into(),
                url: endpoint,
                card: None,
                protocol: "mcp",
                version: "2026-07-28".into(),
                scopes: vec![],
                limit: Duration::from_secs(2),
                record: None,
            };
            let result = peer
                .exchange("close", Value::Null, &HeaderMap::new(), None)
                .await;
            assert_eq!(result.is_ok(), outcome == "ok");
            let event = timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(event["operation"], "close");
            assert_eq!(event["outcome"], outcome);
        }
    }
}

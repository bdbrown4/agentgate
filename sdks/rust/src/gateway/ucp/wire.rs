use super::*;
use crate::doctor::decode_object;
use axum::http::header::CONTENT_TYPE;

const LIMIT: usize = 256 * 1024;
static MEDIA: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^application/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$"#).unwrap()
});
static PROFILE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^profile="([^"\\\s]+)"$"#).unwrap());
static ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]{0,255}$").unwrap());
fn valid_uuid(s: &str) -> bool {
    s.len() == 36 && Uuid::parse_str(s).is_ok()
}
fn platform(h: &HeaderMap) -> Option<&str> {
    Some(PROFILE.captures(header(h, "ucp-agent"))?.get(1)?.as_str())
}
fn private(mut reply: Response) -> Response {
    set(reply.headers_mut(), "cache-control", "private, no-store");
    reply
}
fn reject(code: u16, error: &str, allow: Option<&str>) -> Response {
    let mut res = private(json_response(code, json!({"error":error})));
    if let Some(value) = allow {
        set(res.headers_mut(), "allow", value)
    }
    res
}
fn denied(allow: &str) -> Response {
    reject(405, "method_not_allowed", Some(allow))
}

async fn read(h: &HeaderMap, body: Body, json: bool) -> UcpResult<(Bytes, Value)> {
    if json && !MEDIA.is_match(header(h, "content-type"))
        || h.contains_key("content-encoding")
            && !header(h, "content-encoding").eq_ignore_ascii_case("identity")
    {
        return Err(UcpError::public(
            415,
            "invalid_request",
            "Expected uncompressed UTF-8 application/json",
        ));
    }
    let large = || UcpError::public(413, "request_too_large", "UCP body exceeds 256 KiB");
    let declared = if h.contains_key("content-length") {
        let n = header(h, "content-length");
        if n.is_empty() || !n.bytes().all(|c| c.is_ascii_digit()) {
            return Err(UcpError::bad());
        }
        let size = n.parse::<usize>().map_err(|_| large())?;
        if size > LIMIT {
            return Err(large());
        }
        Some(size)
    } else {
        None
    };
    let data = tokio::time::timeout(Duration::from_secs(10), to_bytes(body, LIMIT))
        .await
        .map_err(|_| UcpError::public(408, "request_timeout", "UCP body read timed out"))?
        .map_err(|_| large())?;
    if declared.is_some_and(|n| n != data.len()) || !json && !data.is_empty() {
        return Err(UcpError::bad());
    }
    let value = if json {
        decode_object(&data).ok_or_else(UcpError::bad)?
    } else {
        json!({})
    };
    Ok((data, value))
}

impl Engine {
    async fn execute(&self, op: &Operation, input: UcpRequest, env: Value) -> UcpResult {
        let allowed: HashSet<_> = env["payment_handlers"]
            .as_object()
            .into_iter()
            .flat_map(|o| o.values())
            .flat_map(rows)
            .map(|h| str_field(h, "id").to_string())
            .collect();
        if op.cap == "checkout"
            && rows(&input.body["payment"]["instruments"])
                .iter()
                .any(|item| !allowed.contains(str_field(item, "handler_id")))
        {
            return Err(UcpError::public(
                400,
                "payment_handler_unsupported",
                "No matching payment handler",
            ));
        }
        if op.mutation && !input.idempotency_key.as_deref().is_some_and(valid_uuid)
            || op.path.contains("{id}") && !input.id.as_ref().is_some_and(|s| ID.is_match(s))
        {
            return Err(UcpError::bad());
        }
        if input.cancellation.is_cancelled() {
            return Err(UcpError::internal());
        }
        let mut data = if op.cap.starts_with("catalog.") {
            self.catalog(op, input).await?
        } else {
            self.merchant
                .as_ref()
                .ok_or_else(UcpError::internal)?
                .execute(op, input, allowed)
                .await?
        };
        data["ucp"] = env;
        Ok(data)
    }
    fn url(&self, uri: &Uri) -> String {
        format!(
            "{}{}",
            self.site,
            uri.path_and_query().map_or("/", |s| s.as_str())
        )
    }
    pub(super) async fn tool(&self, op: &Operation, mut args: Value, call: Call) -> UcpResult {
        let meta = &args["meta"];
        let who = str_field(&meta["ucp-agent"], "profile").to_string();
        let key = meta["idempotency-key"].as_str().map(str::to_owned);
        let r = call.request;
        let h = &r.headers;
        if h.contains_key("ucp-agent") && platform(h) != Some(&who)
            || h.contains_key("idempotency-key")
                && key.as_deref() != Some(header(h, "idempotency-key"))
        {
            return Err(UcpError::bad());
        }
        let env = self.negotiate(&who, "mcp", &op.cap)?;
        let input = UcpRequest {
            operation: op.name.clone(),
            platform: who,
            transport: "mcp",
            idempotency_key: key,
            id: args["id"].as_str().map(str::to_owned),
            method: r.method.clone(),
            url: self.url(&r.uri),
            headers: h.clone(),
            raw_body: r.body.clone(),
            body: op
                .field
                .as_ref()
                .map_or_else(|| json!({}), |k| args[k].take()),
            cancellation: call.cancellation,
            principal: None,
            approved_checkout: None,
        };
        self.execute(op, input, env).await
    }
}

impl UcpGateway {
    /// Serve a single HTTP request, removing any session allocated by the underlying MCP handler.
    pub async fn handle(&self, req: Request) -> Response {
        let head = req.method() == Method::HEAD;
        let mut res = match AssertUnwindSafe(self.dispatch(req))
            .catch_unwind()
            .await
            .unwrap_or_else(|_| Err(UcpError::internal()))
        {
            Ok(v) => v,
            Err(e) => private(json_response(
                if (200..=599).contains(&e.status) {
                    e.status
                } else {
                    500
                },
                e.data(),
            )),
        };
        if head {
            *res.body_mut() = Body::empty()
        }
        res
    }
    async fn dispatch(&self, req: Request) -> UcpResult<Response> {
        let h = req.headers();
        let uri = req.uri();
        let path = uri.path();
        let origin = Url::parse(&self.engine.site).map_err(|_| UcpError::internal())?;
        let host = &origin[url::Position::BeforeHost..url::Position::AfterPort];
        if h.get_all("host").iter().count() > 1
            || h.contains_key("host") && !header(h, "host").eq_ignore_ascii_case(host)
            || uri
                .authority()
                .is_some_and(|a| !a.as_str().eq_ignore_ascii_case(host))
            || uri.scheme_str().is_some_and(|s| s != origin.scheme())
            || uri.authority().is_none() && !h.contains_key("host")
        {
            return Ok(reject(403, "forbidden", None));
        }
        if path == "/.well-known/ucp" {
            if !matches!(*req.method(), Method::GET | Method::HEAD) {
                return Ok(denied("GET, HEAD"));
            }
            let mut out = json_response(200, self.document.clone());
            let headers = out.headers_mut();
            headers.insert(
                CONTENT_TYPE,
                HeaderValue::from_static("application/json; charset=utf-8"),
            );
            set(headers, "cache-control", "public, max-age=300");
            set(headers, "access-control-allow-origin", "*");
            set(headers, "x-content-type-options", "nosniff");
            return Ok(out);
        }
        if h.contains_key("authorization") && h.contains_key("x-api-key")
            || [
                "authorization",
                "x-api-key",
                "origin",
                "ucp-agent",
                "content-type",
                "content-encoding",
                "content-length",
                "request-id",
                "idempotency-key",
                "signature",
            ]
            .iter()
            .any(|k| h.get_all(*k).iter().count() > 1)
        {
            return Err(UcpError::bad());
        }
        if h.contains_key("origin") && header(h, "origin") != self.engine.site {
            return Ok(reject(403, "forbidden", None));
        }
        if path == "/ucp/mcp" {
            if req.method() == Method::OPTIONS {
                return Ok(self.mcp.handle(req).await);
            }
            if req.method() != Method::POST {
                return Ok(denied("POST, OPTIONS"));
            }
            let (parts, body) = req.into_parts();
            let (data, env) = read(&parts.headers, body, true).await?;
            if env["method"] == "tools/call"
                && !env["id"].is_string()
                && !env["id"]
                    .as_f64()
                    .is_some_and(|n| n.abs() < 9007199254740992. && n.fract() == 0.)
            {
                return Err(UcpError::bad());
            }
            let mut out = self
                .mcp
                .handle(Request::from_parts(parts, Body::from(data)))
                .await;
            if let Some(s) = out
                .headers_mut()
                .remove("mcp-session-id")
                .and_then(|v| v.to_str().ok().map(str::to_owned))
            {
                self.mcp.mcp.close(&s);
            }
            return Ok(private(out));
        }
        let mut methods = vec![];
        for op in &self.operations {
            let Some(m) = op.pattern.captures(path) else {
                continue;
            };
            if op.method != req.method().as_str() {
                methods.push(op.method.as_str());
                continue;
            }
            let id = m.get(1).map(|s| s.as_str().to_string());
            let who = platform(h).ok_or_else(UcpError::bad)?.to_string();
            if !valid_uuid(header(h, "request-id")) {
                return Err(UcpError::bad());
            }
            let env = self.engine.negotiate(&who, "rest", &op.cap)?;
            let key = h
                .get("idempotency-key")
                .and_then(|s| s.to_str().ok())
                .map(str::to_owned);
            if op.mutation && !key.as_deref().is_some_and(valid_uuid) {
                return Err(UcpError::bad());
            }
            let (parts, body) = req.into_parts();
            let (data, value) = read(&parts.headers, body, op.field.is_some()).await?;
            let token = CancellationToken::new();
            let _drop = token.clone().drop_guard();
            let input = UcpRequest {
                operation: op.name.clone(),
                platform: who,
                transport: "rest",
                idempotency_key: key,
                id,
                method: parts.method,
                url: self.engine.url(&parts.uri),
                headers: parts.headers,
                raw_body: data,
                body: value,
                cancellation: token,
                principal: None,
                approved_checkout: None,
            };
            let value = self.engine.execute(op, input, env).await?;
            return Ok(private(json_response(
                if op.name.starts_with("create_") {
                    201
                } else {
                    200
                },
                value,
            )));
        }
        Ok(if methods.is_empty() {
            reject(404, "not_found", None)
        } else {
            denied(&methods.join(", "))
        })
    }
}

use super::*;
use crate::gateway::{AgentGateway, Call, GatewayError, GatewayResult, HttpRequest, Principal};
use axum::{
    body::{Body, to_bytes},
    http::{HeaderName, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{FutureExt, future::BoxFuture};
use std::{future::Future, panic::AssertUnwindSafe};
use tokio::time::sleep;

const REFUND: &str =
    "Payment accepted but delivery failed. It is under refund review - do not pay again.";
const FAILED: &str =
    "Payment accepted but delivery failed. Retry with the same credential - no second charge.";
fn problem(code: &str) -> Value {
    let (name, detail) = match code {
        "payment_required" => (
            "payment-required",
            "Payment is required for this resource. Retry with an MPP credential.",
        ),
        "malformed" => (
            "malformed-credential",
            "The credential is malformed. Retry with a valid MPP credential.",
        ),
        "invalid_challenge" => (
            "invalid-challenge",
            "The challenge is not valid here. Retry with the challenge this resource issued.",
        ),
        "request_mismatch" => (
            "verification-failed",
            "The credential was issued for a different request. Retry with a credential for this exact request.",
        ),
        "method_mismatch" => (
            "verification-failed",
            "The credential is for another payment method. Retry with a supported method.",
        ),
        "unsupported_method" => (
            "method-unsupported",
            "The payment method is not supported here. Retry with a supported method.",
        ),
        "expired" => (
            "payment-expired",
            "The challenge expired. Retry with a fresh challenge.",
        ),
        "verification_failed" => (
            "verification-failed",
            "The payment could not be verified. Retry with a valid credential, or contact the operator with your receipt.",
        ),
        "in_progress" => (
            "payment-required",
            "The payment is already being processed. Retry with the same credential shortly - you will not be charged twice.",
        ),
        _ => return problem("verification_failed"),
    };
    let title = name
        .split('-')
        .map(|s| s[..1].to_ascii_uppercase() + &s[1..])
        .collect::<Vec<_>>()
        .join(" ");
    json!({"error":code,"status":402,"type":format!("https://paymentauth.org/problems/{name}"),"title":title,"detail":detail})
}
fn set(r: &mut Response, key: &str, value: &str) {
    if let (Ok(k), Ok(v)) = (
        HeaderName::from_bytes(key.as_bytes()),
        HeaderValue::from_bytes(value.as_bytes()),
    ) {
        r.headers_mut().insert(k, v);
    }
}
fn reply(status: StatusCode, data: Value) -> Response {
    (
        status,
        [
            ("cache-control", "private, no-store"),
            ("content-type", "application/json; charset=utf-8"),
        ],
        data.to_string(),
    )
        .into_response()
}
fn failure(e: Failure) -> MppError {
    e.downcast::<MppError>().map(|v| *v).unwrap_or(MppError {
        // Storage and processing errors do not establish that payment failed.
        code: "in_progress",
        receipt: None,
    })
}

type HttpDelivery =
    Arc<dyn Fn(Arc<HttpRequest>, Value) -> BoxFuture<'static, StoreResult<Response>> + Send + Sync>;
type ToolDelivery =
    Arc<dyn Fn(Value, Value) -> BoxFuture<'static, StoreResult<Value>> + Send + Sync>;
pub type MppRequest =
    Arc<dyn Fn(Arc<HttpRequest>) -> BoxFuture<'static, StoreResult<Value>> + Send + Sync>;
pub type MppFailureHandler =
    Arc<dyn Fn(&(dyn std::error::Error + Send + Sync), &Value) -> MppFailure + Send + Sync>;
pub enum MppFailure {
    Retry,
    RefundReview,
}

/// The second callback argument includes a stable fulfillmentId and the acceptance receipt.
pub struct MppTool {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
    /// How long MCP waits for delivery. Accepted work continues in the
    /// background so a retry with the original credential can collect it.
    pub timeout: Duration,
    deliver: ToolDelivery,
}
impl MppTool {
    pub fn new<F, Fut>(name: &str, input_schema: Value, deliver: F) -> Self
    where
        F: Fn(Value, Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = StoreResult<Value>> + Send + 'static,
    {
        Self {
            name: name.into(),
            description: None,
            input_schema,
            timeout: Duration::from_secs(30),
            deliver: Arc::new(move |args, info| Box::pin(deliver(args, info))),
        }
    }
}

/// A paid resource. Use fulfillmentId for downstream idempotency.
pub struct MppResource {
    mpp: Arc<Mpp>,
    path: String,
    price: Money,
    deliver: HttpDelivery,
    pub method: Method,
    pub description: Option<String>,
    pub auth: Option<bool>,
    pub request: Option<MppRequest>,
    pub on_delivery_failure: Option<MppFailureHandler>,
    pub mcp_tool: Option<MppTool>,
}
impl MppResource {
    pub fn new<F, Fut>(mpp: Arc<Mpp>, path: &str, price: Money, deliver: F) -> Self
    where
        F: Fn(Arc<HttpRequest>, Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = StoreResult<Response>> + Send + 'static,
    {
        Self {
            mpp,
            path: path.into(),
            price,
            deliver: Arc::new(move |req, info| Box::pin(deliver(req, info))),
            method: Method::GET,
            description: None,
            auth: None,
            request: None,
            on_delivery_failure: None,
            mcp_tool: None,
        }
    }
    fn label(&self) -> String {
        self.price.to_string()
    }
    fn bind(&self, mut request: Value, p: &Principal) -> StoreResult<Value> {
        let f = &self.price.format;
        let map = request.as_object_mut().ok_or_else(malformed)?;
        map.remove("agAccount");
        if !p.anonymous {
            let raw = jcs(&json!(["subject", p.tenant.as_deref().unwrap_or(""), p.id]));
            map.insert("agAccount".into(), json!(b64(mac(&raw, &self.mpp.key))));
        }
        request["amount"] =
            json!({"currency":f.code,"decimals":f.decimals,"minor":self.price.minor});
        if let Some(net) = &f.network {
            request["amount"]["network"] = json!(net)
        }
        Ok(request)
    }
    async fn prior(&self, id: &str) -> (String, Value) {
        if let Ok(Some(row)) = self.mpp.outcome(id).await {
            (
                row["status"].as_str().unwrap_or("delivered").into(),
                row["delivered"].clone(),
            )
        } else {
            ("pending".into(), json!({}))
        }
    }
    async fn fulfill<F, Fut>(&self, v: &Value, run: F) -> (String, Value)
    where
        F: FnOnce(Value) -> Fut + Send,
        Fut: Future<Output = StoreResult<Value>> + Send,
    {
        let id = field(&v["challenge"], "id");
        if !v["claim"].is_string() {
            return self.prior(id).await;
        }
        let delivery = async {
            let mut info = v.clone();
            info["fulfillmentId"] = json!(id);
            let answer = AssertUnwindSafe(async { run(info.clone()).await })
                .catch_unwind()
                .await
                .unwrap_or_else(|_| Err("delivery failed".into()));
            match answer {
                Ok(data) => {
                    if self.mpp.record(v, &data).await.unwrap_or(false) {
                        return ("delivered".into(), data);
                    }
                }
                Err(e) => {
                    let decision = std::panic::catch_unwind(AssertUnwindSafe(|| {
                        self.on_delivery_failure
                            .as_ref()
                            .map_or(MppFailure::Retry, |f| f(e.as_ref(), &info))
                    }));
                    let state = match decision {
                        Ok(MppFailure::Retry) => "failed",
                        _ => "refund-review",
                    };
                    if self.mpp.fail(v, state).await.unwrap_or(false) {
                        return (state.into(), json!({}));
                    }
                }
            }
            self.prior(id).await
        };
        let heartbeat = async {
            loop {
                sleep((self.mpp.lease() / 3).max(Duration::from_millis(10))).await;
                if matches!(self.mpp.renew(v).await, Ok(false)) {
                    return;
                }
            }
        };
        // The delivery task owns the heartbeat. It stops once the delivery
        // finishes, even if the original HTTP/MCP waiter has already gone.
        tokio::pin!(delivery);
        tokio::select! {result=&mut delivery=>result,()=heartbeat=>delivery.await}
    }

    fn challenge(
        &self,
        request: &Value,
        path: &str,
        alt: bool,
        error: MppError,
    ) -> StoreResult<Response> {
        let code = error.code;
        let mut body = problem(code);
        let mut raw = None;
        if let Some(receipt) = &error.receipt {
            body["receipt"] = receipt.clone();
            if code == "verification_failed" {
                body["detail"] = json!(REFUND)
            }
        }
        if error.receipt.is_none() && code != "in_progress" {
            let desc = self
                .description
                .clone()
                .unwrap_or_else(|| format!("{} {} for {}", self.method, path, self.label()));
            let c = self.mpp.issue(
                request,
                &json!({"description":desc,"header":alt.then_some(HEADER)}),
            )?;
            let mut c = c;
            if !desc.is_ascii() {
                body["description"] = json!(desc);
                c.as_object_mut()
                    .expect("issued challenge")
                    .remove("description");
            }
            let header = serialize_challenge(&c)?;
            body["challenge"] = json!(header);
            raw = Some(header);
            if !matches!(code, "in_progress" | "expired") {
                body["amount"] = json!(self.price);
                body["method"] = c["method"].clone()
            }
        }
        let mut r = reply(StatusCode::PAYMENT_REQUIRED, body);
        set(
            &mut r,
            "access-control-expose-headers",
            "WWW-Authenticate, Payment-Receipt",
        );
        if let Some(s) = raw {
            set(&mut r, "www-authenticate", &s);
            if !matches!(code, "in_progress" | "expired") {
                set(&mut r, "vary", "Authorization, Payment-Authorization")
            }
        }
        if let Some(receipt) = error.receipt {
            set(&mut r, "payment-receipt", &encode_receipt(&receipt))
        }
        if code == "in_progress" {
            set(&mut r, "retry-after", "1")
        }
        Ok(r)
    }

    async fn http(
        &self,
        req: Arc<HttpRequest>,
        p: Principal,
        required: bool,
    ) -> StoreResult<Response> {
        if required && p.anonymous {
            let mut res = reply(StatusCode::UNAUTHORIZED, json!({"error":"unauthorized"}));
            set(&mut res, "www-authenticate", "Bearer");
            return Ok(res);
        }
        let read = |k: &str| {
            req.headers
                .get(k)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
        };
        let alt = read("authorization")
            .split_once(char::is_whitespace)
            .is_some_and(|(s, _)| s.eq_ignore_ascii_case("bearer"));
        let transport = if alt { HEADER } else { "Authorization" };
        let token = read(transport);
        let path = req.uri.path();
        let request = if let Some(resolve) = &self.request {
            resolve(req.clone()).await?
        } else {
            let q = req
                .uri
                .query()
                .filter(|s| !s.is_empty())
                .map(|s| {
                    // Align with URL.search for HTTP(S) special queries.
                    const ESCAPE: &percent_encoding::AsciiSet = &percent_encoding::CONTROLS
                        .add(b' ')
                        .add(b'"')
                        .add(b'#')
                        .add(b'<')
                        .add(b'>')
                        .add(b'\'');
                    format!("?{}", percent_encoding::utf8_percent_encode(s, ESCAPE))
                })
                .unwrap_or_default();
            let mut terms = json!({"path":path,"method":req.method.as_str(),"query":q});
            if req.method == Method::POST && !req.body.is_empty() {
                terms["bodyHash"] = json!(b64(Sha256::digest(&req.body)))
            }
            terms
        };
        let terms = self.bind(request, &p)?;
        if token.is_empty() {
            return self.challenge(
                &terms,
                path,
                alt,
                MppError {
                    code: "payment_required",
                    receipt: None,
                },
            );
        }
        let v = match self
            .mpp
            .verify_at(token, &terms, None, Some(transport))
            .await
        {
            Ok(value) => value,
            Err(e) => return self.challenge(&terms, path, alt, failure(e)),
        };
        let (status, data) = self
            .fulfill(&v, |info| async move {
                let response = (self.deliver)(req, info).await?;
                let mut fields = json!({});
                for (k, v) in response.headers() {
                    match k.as_str() {
                        "authorization"
                        | "set-cookie"
                        | "proxy-authorization"
                        | "payment-authorization"
                        | "connection"
                        | "transfer-encoding"
                        | "content-length" => continue,
                        key => {
                            // HTTP headers may contain UTF-8 outside visible ASCII.
                            // Preserve repeated end-to-end fields on initial delivery and replay.
                            if let Ok(text) = std::str::from_utf8(v.as_bytes()) {
                                fields[key] = match fields[key].as_str() {
                                    Some(previous) => json!(format!("{previous}, {text}")),
                                    None => json!(text),
                                };
                            }
                        }
                    }
                }
                let code = response.status().as_u16();
                let body = to_bytes(response.into_body(), 16 * 1024 * 1024).await?;
                Ok(match std::str::from_utf8(&body) {
                    Ok(text) => json!({"status":code,"headers":fields,"body":text}),
                    Err(_) => json!({"status":code,"headers":fields,"body":BASE64_STANDARD.encode(&body),"bodyEncoding":"base64"}),
                })
            })
            .await;
        let receipt = &v["receipt"];
        let mut res = match status.as_str() {
            "delivered" => {
                let body = field(&data, "body");
                let mut out = Response::new(if data["bodyEncoding"] == "base64" {
                    Body::from(BASE64_STANDARD.decode(body)?)
                } else {
                    Body::from(body.to_owned())
                });
                *out.status_mut() =
                    StatusCode::from_u16(u16::try_from(data["status"].as_u64().unwrap_or(200))?)?;
                if let Some(map) = data["headers"].as_object() {
                    for (k, val) in map {
                        if let Some(s) = val.as_str() {
                            set(&mut out, k, s)
                        }
                    }
                }
                out
            }
            "pending" => {
                let mut body = problem("in_progress");
                body["receipt"] = receipt.clone();
                let mut r = reply(StatusCode::PAYMENT_REQUIRED, body);
                set(&mut r, "retry-after", "1");
                r
            }
            _ => {
                let parked = status == "refund-review";
                reply(
                    StatusCode::BAD_GATEWAY,
                    json!({"error":if parked{"refund_review"}else{"delivery_failed"},"detail":if parked{REFUND}else{FAILED},"receipt":receipt}),
                )
            }
        };
        set(&mut res, "cache-control", "private, no-store");
        set(&mut res, "payment-receipt", &encode_receipt(receipt));
        Ok(res)
    }

    async fn tool(&self, args: Value, call: Call) -> StoreResult<Value> {
        let t = self.mcp_tool.as_ref().ok_or_else(malformed)?;
        let terms = self.bind(
            json!({"tool":t.name,"argumentsHash": digest(&jcs(&args))}),
            &call.principal,
        )?;
        let token = field(&call.meta, "org.paymentauth/credential");
        if token.is_empty() {
            let c = self.mpp.issue(
                &terms,
                &json!({"description":format!("One-time {} for {}",t.name,self.label())}),
            )?;
            return Ok(
                json!({"content":[],"error":{"code":-32042,"message":"Payment Required","data":{
       "challenge":serialize_challenge(&c)?,"amount":self.price,"method":c["method"]}}}),
            );
        }
        let v = match self
            .mpp
            .verify_at(token, &terms, None, Some("Authorization"))
            .await
        {
            Ok(v) => v,
            Err(e) => {
                let error = failure(e);
                let detail = if error.receipt.is_some() && error.code == "verification_failed" {
                    json!(REFUND)
                } else {
                    problem(error.code)["detail"].clone()
                };
                let mut data = json!({"error":error.code,"detail":detail});
                if let Some(receipt) = error.receipt {
                    data["receipt"] = receipt;
                } else if error.code != "in_progress" {
                    let c = self.mpp.issue(&terms, &json!({}))?;
                    data["challenge"] = json!(serialize_challenge(&c)?);
                    data["method"] = c["method"].clone();
                }
                let (code, message) = if error.code == "in_progress" {
                    (
                        -32603,
                        "Payment in progress. Retry with the same credential.",
                    )
                } else {
                    (-32043, "Payment verification failed")
                };
                return Ok(
                    json!({"content":[],"error":{"code":code,"message":message,"data":data}}),
                );
            }
        };
        let (status, mut data) = self.fulfill(&v, |info| (t.deliver)(args, info)).await;
        let reference = field(&v["receipt"], "reference");
        let message = match status.as_str() {
            "delivered" => format!("Paid {}; receipt {reference}.", self.label()),
            "refund-review" => format!(
                "Payment accepted ({reference}) but delivery failed; it is under refund review - do not pay again."
            ),
            "failed" => format!(
                "Payment accepted ({reference}) but delivery failed. Retry with the same credential - no second charge."
            ),
            _ => format!(
                "Payment accepted ({reference}); delivery is still in progress elsewhere. Retry with the same credential - no second charge."
            ),
        };
        if status != "delivered" {
            data = json!({"isError":true})
        }
        if !data.is_object() {
            return Err(malformed());
        }
        if data.get("content").is_none() {
            data["content"] = json!([{"type":"text","text":message}])
        }
        data["_meta"] = json!({"org.paymentauth/receipt":v["receipt"]});
        Ok(data)
    }
    pub fn mount(self, g: &mut AgentGateway) -> GatewayResult<Arc<Self>> {
        if !matches!(self.method, Method::POST | Method::GET)
            || self.price.validate(true, None).is_err()
        {
            return Err(GatewayError::internal("Invalid MPP resource"));
        }
        let required = self.auth.unwrap_or_else(|| g.has_identity());
        let surface = Arc::new(self);
        let s = surface.clone();
        g.route(
            surface.method.clone(),
            &surface.path,
            surface.auth != Some(false),
            move |_, req, p| {
                let handler = s.clone();
                async move {
                    // Keep verification, delivery, claim renewal and durable receipt
                    // writes in one task, independent of the request lifetime.
                    tokio::spawn(async move { handler.http(req, p, required).await })
                        .await
                        .unwrap_or_else(|_| Err("payment task failed".into()))
                        .unwrap_or_else(|_| {
                            reply(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                json!({"error":"internal_error"}),
                            )
                        })
                }
            },
        )?;
        if let Some(tool) = &surface.mcp_tool {
            let s = surface.clone();
            let desc = tool
                .description
                .as_ref()
                .or(surface.description.as_ref())
                .map(String::as_str)
                .unwrap_or("A one-time paid tool (MPP).");
            let timeout_ms = u32::try_from(tool.timeout.as_millis())
                .map_err(|_| GatewayError::internal("Invalid MPP timeout"))?;
            let info = json!({"name":tool.name,"description":desc,"inputSchema":tool.input_schema,"public":true,"timeoutMs":timeout_ms});
            g.tool(info, move |args, call| {
                let handler = s.clone();
                async move {
                    if required && call.principal.anonymous {
                        return Ok(json!({"content":[],"error":{"code":-32001,"message":"Authentication required"}}));
                    }
                    tokio::spawn(async move { handler.tool(args, call).await })
                        .await
                        .map_err(|_| GatewayError::internal("MPP unavailable"))?
                        .map_err(|_| GatewayError::internal("MPP unavailable"))
                }
            })?;
        }
        Ok(surface)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{payments::MoneyFormat, state::MemoryStore};
    use std::sync::atomic::{AtomicI64, Ordering};

    #[tokio::test]
    async fn dropping_delivery_stops_renewal_and_permits_recovery() -> StoreResult<()> {
        let store: SharedStore = Arc::new(MemoryStore::new());
        let now = Arc::new(AtomicI64::new(1000));
        let method = Arc::new(SandboxMppMethod {
            secret: "fixture".into(),
        });
        let mut mpp = Mpp::new(
            store.clone(),
            "fixture",
            "key",
            vec![method.clone()],
            "sandbox",
        )?;
        mpp.set_durations(Duration::from_secs(60), Duration::from_millis(90))?;
        mpp.now = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let terms = json!({"resource":"preview"});
        let challenge = mpp.issue(&terms, &json!({}))?;
        let id = field(&challenge, "id");
        let token = encode_credential(&json!({"challenge":challenge,"payload":method.issue(id)}));
        let v = mpp.verify(&token, &terms, None).await?;
        let marker = format!("mpp:claim:{id}");
        let mpp = Arc::new(mpp);
        let resource = MppResource::new(
            mpp.clone(),
            "/report",
            Money::new(125, MoneyFormat::new("USD", 2, None)?)?,
            |_, _| async { Ok(StatusCode::OK.into_response()) },
        );
        now.store(1010, Ordering::SeqCst);
        let seen = async {
            loop {
                if store
                    .get(&marker)
                    .await
                    .unwrap()
                    .is_some_and(|m| m["at"] == 1010)
                {
                    return;
                }
                sleep(Duration::from_millis(5)).await;
            }
        };
        // Drop the handler and its pending renewal at the same time.
        tokio::select! {
            _ = resource.fulfill(&v,|_| std::future::pending()) => panic!("pending delivery returned early"),
            result = tokio::time::timeout(Duration::from_secs(2), seen) => result?,
        }
        now.store(1250, Ordering::SeqCst);
        sleep(Duration::from_millis(100)).await;
        assert_eq!(store.get(&marker).await?.unwrap()["at"], 1010);
        let v2 = mpp.verify(&token, &terms, None).await?;
        assert_eq!(v["receipt"], v2["receipt"]);
        assert_ne!(v["claim"], v2["claim"]);
        assert!(!mpp.record(&v, &json!({"worker":"old"})).await?);
        assert!(mpp.record(&v2, &json!({"worker":"new"})).await?);
        Ok(())
    }
}

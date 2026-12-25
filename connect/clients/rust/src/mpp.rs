use super::approval::{SITE, exchange_shared};
use super::*;
use agentgate_connect::{
    gateway::{AgentGateway, ApiKey, Options},
    payments::*,
};
use async_trait::async_trait;
use axum::{
    http::{Method, StatusCode},
    response::IntoResponse,
};
use std::sync::atomic::{AtomicUsize, Ordering};
struct Adapter {
    sandbox: SandboxMppMethod,
    verifies: AtomicUsize,
    deliveries: AtomicUsize,
    delay: u64,
    failed: bool,
}
#[async_trait]
impl MppMethod for Adapter {
    fn capabilities(&self) -> Value {
        self.sandbox.capabilities()
    }
    async fn verify(&self, c: &Value, p: &Value) -> StoreResult<String> {
        self.verifies.fetch_add(1, Ordering::Relaxed);
        self.sandbox.verify(c, p).await
    }
}
impl Adapter {
    async fn deliver(&self, info: Value) -> StoreResult<Value> {
        self.deliveries.fetch_add(1, Ordering::Relaxed);
        if self.delay > 0 {
            tokio::time::sleep(Duration::from_millis(self.delay)).await
        }
        if self.failed {
            return Err("private provider error".into());
        }
        Ok(json!({"source":"report","id":info["fulfillmentId"]}))
    }
}
async fn check(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let method = Arc::new(Adapter {
        sandbox: SandboxMppMethod::new(Some("local-sandbox-only"))?,
        verifies: AtomicUsize::new(0),
        deliveries: AtomicUsize::new(0),
        delay: c["delay"].as_u64().unwrap_or(0),
        failed: !c["failure"].is_null(),
    });
    let mut m = Mpp::new(
        store.clone(),
        "review.example",
        "fixture-mpp-key",
        vec![method.clone()],
        "sandbox",
    )?;
    if let Some(clock) = c["clock"].as_i64() {
        m.now = Arc::new(move || clock)
    }
    if let Some(lease) = c["lease"].as_f64() {
        m.set_durations(Duration::from_secs(300), Duration::from_secs_f64(lease))?
    }
    let value = &c["value"];
    let raw = text(c, "value");
    match text(c, "action") {
        "constants" => return Ok(json!([MPP_DRAFT, MPP_MCP_BINDING, method.capabilities()])),
        "parse" => return parse_challenge(raw),
        "serialize" => return Ok(json!(serialize_challenge(value)?)),
        "decode" => return decode_credential(raw),
        "authorize" => {
            let ch = parse_challenge(raw)?;
            return Ok(json!(encode_credential(
                &json!({"challenge":raw,"payload":method.sandbox.issue(text(&ch,"id"))})
            )));
        }
        "issue" => return m.issue(value, &c["options"]),
        "verify" => {
            return m
                .verify(raw, &c["request"], c["paymentMethod"].as_str())
                .await;
        }
        "outcome" => return Ok(json!(m.outcome(raw).await?)),
        "renew" => return Ok(json!(m.renew(value).await?)),
        "record" => return Ok(json!(m.record(value, &c["delivered"]).await?)),
        "fail" => {
            return Ok(json!(
                m.fail(value, c["state"].as_str().unwrap_or("failed"))
                    .await?
            ));
        }
        "http" => (),
        _ => return Err("unknown action".into()),
    }
    let auth = c["auth"] == true;
    let mut g = AgentGateway::new(Options {
        base_path: "/api".into(),
        keys: if auth {
            ["alice", "bob"]
                .into_iter()
                .map(|k| ApiKey {
                    key: k.into(),
                    name: None,
                    scopes: vec!["*".into()],
                })
                .collect()
        } else {
            vec![]
        },
        ..Options::site("Pay", SITE)
    })?;
    let web = method.clone();
    let mut s = MppResource::new(
        Arc::new(m),
        "/report",
        Money::new(175, MoneyFormat::new("USD", 2, None)?)?,
        move |_, info| {
            let app = web.clone();
            async move {
                let data = app.deliver(info).await?;
                Ok((
                    StatusCode::CREATED,
                    [("content-type", "application/json"), ("x-report", "ready")],
                    data.to_string(),
                )
                    .into_response())
            }
        },
    );
    s.auth = Some(auth);
    s.description = Some("Daily \"index\"".into());
    if c["verb"] == "POST" {
        s.method = Method::POST
    }
    let review = matches!(text(c, "failure"), "refund-review" | "throws");
    s.on_delivery_failure = Some(Arc::new(move |_, _| {
        if review {
            MppFailure::RefundReview
        } else {
            MppFailure::Retry
        }
    }));
    if let Some(edition) = c["custom"].as_str() {
        let request = json!({"edition":edition});
        s.request = Some(Arc::new(move |_| {
            let q = request.clone();
            Box::pin(async move { Ok(q) })
        }));
    }
    let rpc = method.clone();
    s.mcp_tool = Some(MppTool::new(
        "paid_report",
        json!({"type":"object"}),
        move |args, info| {
            let app = rpc.clone();
            async move {
                let mut result = app.deliver(info).await?;
                result["arg"] = args["q"].clone();
                Ok(json!({"data":result}))
            }
        },
    ));
    s.mount(&mut g)?;
    let mut result = exchange_shared(Arc::new(g), c).await?;
    result["verifies"] = json!(method.verifies.load(Ordering::Relaxed));
    result["deliveries"] = json!(method.deliveries.load(Ordering::Relaxed));
    Ok(result)
}
pub async fn run(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    match check(store, c).await {
        Ok(v) => Ok(v),
        Err(e) => {
            if let Some(p) = e.downcast_ref::<MppError>() {
                Ok(json!({"refused":true,"code":p.code}))
            } else {
                Err(e)
            }
        }
    }
}

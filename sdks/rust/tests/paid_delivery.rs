//! Exercise the actual gateway adapters without opening a listener or making a payment.
use agentgate_connect::{
    AgentGateway,
    gateway::{
        Options, Principal,
        approval::{ApprovalGate, ApprovalOptions},
    },
    payments::*,
    state::{MemoryStore, StoreResult},
};
use async_trait::async_trait;
use axum::{
    body::{Body, to_bytes},
    http::{HeaderValue, Request, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::Notify;
use tokio::time::timeout;

#[derive(Default)]
struct Service {
    verifies: AtomicUsize,
    deliveries: AtomicUsize,
    started: Notify,
    confirm: Notify,
    delivering: Notify,
    finish: Notify,
}
#[async_trait]
impl MppMethod for Service {
    fn capabilities(&self) -> Value {
        json!({"name":"test","idempotent":true})
    }
    async fn verify(&self, _: &Value, _: &Value) -> StoreResult<String> {
        self.verifies.fetch_add(1, Ordering::Relaxed);
        self.started.notify_one();
        self.confirm.notified().await;
        Ok("receipt-1".into())
    }
}
impl Service {
    async fn deliver(&self) {
        self.deliveries.fetch_add(1, Ordering::Relaxed);
        self.delivering.notify_one();
        self.finish.notified().await;
    }
}
type Setup = (Arc<Service>, Arc<AgentGateway>, Arc<Mpp>, Arc<AtomicI64>);
fn setup(auth: bool, wait: Duration) -> StoreResult<Setup> {
    let service = Arc::new(Service::default());
    let mut mpp = Mpp::new(
        Arc::new(MemoryStore::new()),
        "test",
        "key",
        vec![service.clone()],
        "test",
    )?;
    let now = Arc::new(AtomicI64::new(1_700_000_000_000));
    let clock = now.clone();
    mpp.now = Arc::new(move || clock.load(Ordering::Relaxed));
    let mpp = Arc::new(mpp);
    let web = service.clone();
    let mut resource = MppResource::new(
        mpp.clone(),
        "/report",
        Money::new(175, MoneyFormat::new("USD", 2, None)?)?,
        move |_, _| {
            let web = web.clone();
            async move {
                web.deliver().await;
                let mut reply = vec![0xff, 0x00, 0x82].into_response();
                let h = reply.headers_mut();
                h.insert("x-name", HeaderValue::from_bytes("Résumé".as_bytes())?);
                h.append("link", HeaderValue::from_static("</a>"));
                h.append("link", HeaderValue::from_static("</b>"));
                h.insert("set-cookie", HeaderValue::from_static("secret=hidden"));
                Ok(reply)
            }
        },
    );
    resource.description = Some("Résumé 日".into());
    let rpc = service.clone();
    let mut tool = MppTool::new("report", json!({"type":"object"}), move |_, _| {
        let rpc = rpc.clone();
        async move {
            rpc.deliver().await;
            Ok(json!({"data":"complete"}))
        }
    });
    tool.timeout = wait;
    resource.mcp_tool = Some(tool);
    let mut opts = Options::site("Test", "https://test.example");
    opts.origins = vec!["https://shop.example".to_string()];
    if auth {
        opts.verify = Some(Arc::new(|_, _| Box::pin(async { Ok(None) })));
    }
    let mut g = AgentGateway::new(opts)?;
    resource.mount(&mut g)?;
    Ok((service, Arc::new(g), mpp, now))
}
async fn send(g: &Arc<AgentGateway>, tool: bool, token: &str) -> Response {
    let mut req = Request::builder().header("host", "test.example");
    let body = if tool {
        req = req
            .method("POST")
            .uri("/mcp")
            .header("content-type", "application/json")
            .header("accept", "application/json");
        let mut params = json!({"name":"report","arguments":{"item":"a".repeat(55000)}});
        if !token.is_empty() {
            params["_meta"] = json!({"org.paymentauth/credential":token})
        }
        Body::from(
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":params}).to_string(),
        )
    } else {
        req = req.uri("/report?q=foo'bar");
        if !token.is_empty() {
            req = req.header("authorization", format!("Payment {token}"))
        }
        Body::empty()
    };
    g.handle(req.body(body).unwrap()).await
}

async fn body(r: Response) -> StoreResult<Value> {
    Ok(serde_json::from_slice(
        &to_bytes(r.into_body(), 1 << 20).await?,
    )?)
}
async fn offer(g: &Arc<AgentGateway>, tool: bool) -> StoreResult<(Value, String)> {
    let r = send(g, tool, "").await;
    let challenge = if tool {
        let v = body(r).await?;
        assert_eq!(v["error"]["code"], -32042, "{v}");
        v["error"]["data"]["challenge"].as_str().unwrap().to_owned()
    } else {
        assert_eq!(r.status(), 402);
        let text = r.headers()["www-authenticate"].to_str()?.to_owned();
        assert_eq!(body(r).await?["description"], "Résumé 日");
        text
    };
    assert!(challenge.len() < 1024);
    let c = parse_challenge(&challenge)?;
    use base64::prelude::*;
    let terms: Value =
        serde_json::from_slice(&BASE64_URL_SAFE_NO_PAD.decode(c["request"].as_str().unwrap())?)?;
    if tool {
        assert_eq!(terms["argumentsHash"].as_str().unwrap().len(), 43);
    } else {
        assert_eq!(terms["query"], "?q=foo%27bar");
    }
    let token = encode_credential(&json!({"challenge":c,"payload":{"ticket":"selected"}}));
    Ok((c, token))
}
async fn complete(mpp: &Mpp, id: &str) -> StoreResult<()> {
    timeout(Duration::from_secs(3), async {
        loop {
            if mpp
                .outcome(id)
                .await
                .unwrap()
                .is_some_and(|v| v["status"] == "delivered")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await?;
    Ok(())
}
#[tokio::test]
async fn lost_waiter_does_not_drop_verification_or_delivery() -> StoreResult<()> {
    for tool in [false, true] {
        for at_verification in [true, false] {
            let (service, g, mpp, now) = setup(false, Duration::from_secs(60))?;
            let (c, token) = offer(&g, tool).await?;
            let mut f = Box::pin(send(&g, tool, &token));
            if !at_verification {
                service.confirm.notify_one();
            }
            let wait = if at_verification {
                service.started.notified()
            } else {
                service.delivering.notified()
            };
            tokio::select! {
                res=&mut f=>panic!("early reply {:?}",body(res).await),
                res=timeout(Duration::from_secs(3),wait)=>res?,
            }
            drop(f);
            service.confirm.notify_one();
            service.finish.notify_one();
            complete(&mpp, c["id"].as_str().unwrap()).await?;
            now.fetch_add(305_000, Ordering::Relaxed);
            let replay = send(&g, tool, &token).await;
            assert_eq!(replay.status(), StatusCode::OK);
            if tool {
                let v = body(replay).await?;
                assert_eq!(v["result"]["data"], "complete");
                assert!(
                    v["result"]["content"][0]["text"]
                        .as_str()
                        .unwrap()
                        .contains("1.75 USD")
                );
                assert_eq!(
                    v["result"]["_meta"]["org.paymentauth/receipt"]["reference"],
                    "receipt-1"
                );
            } else {
                assert_eq!(replay.headers()["x-name"].as_bytes(), "Résumé".as_bytes());
                assert_eq!(replay.headers()["link"], "</a>, </b>");
                assert!(replay.headers().contains_key("payment-receipt"));
                assert!(!replay.headers().contains_key("set-cookie"));
                assert_eq!(
                    to_bytes(replay.into_body(), 16).await?.as_ref(),
                    [255, 0, 130]
                );
            }
            assert_eq!(service.verifies.load(Ordering::Relaxed), 1);
            assert_eq!(service.deliveries.load(Ordering::Relaxed), 1);
        }
    }
    Ok(())
}
#[tokio::test]
async fn tool_timeout_limits_waiting_and_preserves_receipt() -> StoreResult<()> {
    let (service, g, mpp, _) = setup(false, Duration::from_millis(150))?;
    let (c, token) = offer(&g, true).await?;
    service.confirm.notify_one();
    let v = body(timeout(Duration::from_secs(2), send(&g, true, &token)).await?).await?;
    assert_eq!(v["result"]["isError"], true);
    let pending = body(send(&g, true, &token).await).await?;
    assert_eq!(
        pending["error"]["data"]["receipt"]["reference"],
        "receipt-1"
    );
    assert!(pending["error"]["data"].get("challenge").is_none());
    service.finish.notify_one();
    complete(&mpp, c["id"].as_str().unwrap()).await?;
    assert_eq!(
        body(send(&g, true, &token).await).await?["result"]["data"],
        "complete"
    );
    assert_eq!(service.deliveries.load(Ordering::Relaxed), 1);
    Ok(())
}
#[tokio::test]
async fn same_authentication_for_both_paid_transports() -> StoreResult<()> {
    let (service, g, _, _) = setup(true, Duration::from_secs(2))?;
    assert_eq!(send(&g, false, "").await.status(), 401);
    let v = body(send(&g, true, "").await).await?;
    assert_eq!(v["error"]["code"], -32001);
    assert_eq!(service.verifies.load(Ordering::Relaxed), 0);
    Ok(())
}
#[test]
fn approval_matcher_augments_list() -> StoreResult<()> {
    let gate = ApprovalGate::new(
        Arc::new(MemoryStore::new()),
        ApprovalOptions {
            require: vec!["listed".to_owned()],
            required: Some(Arc::new(|key, _| key == "extra")),
            ..Default::default()
        },
    )?;
    let p = Principal::guest("fixture");
    assert!(gate.is_required("listed", &p));
    assert!(gate.is_required("extra", &p));
    assert!(!gate.is_required("other", &p));
    Ok(())
}
mod support;
use agentgate_connect::state::SharedStore;
use support::Flaky;

struct Recover {
    count: AtomicUsize,
    idempotent: bool,
    mode: &'static str,
}
#[async_trait]
impl MppMethod for Recover {
    fn capabilities(&self) -> Value {
        json!({"name":"test","idempotent":self.idempotent})
    }
    async fn verify(&self, _: &Value, _: &Value) -> StoreResult<String> {
        if self.count.fetch_add(1, Ordering::Relaxed) == 0 {
            match self.mode {
                "panic" => panic!("test panic"),
                "error" => return Err("remote unavailable".into()),
                "declined" => return Err(MppError::refused().into()),
                _ => (),
            }
        }
        Ok("test-receipt".to_owned())
    }
}
fn fixture(
    store: SharedStore,
    mode: &'static str,
    idempotent: bool,
) -> StoreResult<(Mpp, Arc<Recover>)> {
    let service = Arc::new(Recover {
        count: AtomicUsize::new(0),
        mode,
        idempotent,
    });
    let m = Mpp::new(store, "test", "key", vec![service.clone()], "test")?;
    Ok((m, service))
}
fn credential(c: &Value, n: u8) -> String {
    encode_credential(&json!({"challenge":c,"payload":{"ticket":n}}))
}
#[tokio::test]
async fn guard_before_provider_and_recover_acceptance() -> StoreResult<()> {
    for (op, key) in [
        ("add", "mpp:payload:"),
        ("after_add", "mpp:used:"),
        ("after_add", "mpp:payload:"),
        ("after_cas", "mpp:used:"),
        ("set", "mpp:accepted:"),
        ("add", "mpp:outcome:"),
        ("after_add", "mpp:outcome:"),
    ] {
        let store = Arc::new(Flaky::default());
        let (m, p) = fixture(store.clone(), "ok", false)?;
        store.once(op, key);
        let t = json!({"product":"test"});
        let c = m.issue(&t, &json!({}))?;
        let token = credential(&c, 1);
        let v = match m.verify(&token, &t, None).await {
            Ok(v) => v,
            Err(e) => {
                assert_eq!(e.downcast_ref::<MppError>().unwrap().code, "in_progress");
                assert_eq!(p.count.load(Ordering::Relaxed), 0);
                m.verify(&token, &t, None).await?
            }
        };
        store.checked();
        assert_eq!(v["receipt"]["reference"], "test-receipt");
        assert_eq!(p.count.load(Ordering::Relaxed), 1);
        m.record(&v, &json!({})).await?;
        assert!(m.verify(&credential(&c, 2), &t, None).await.is_err());
    }
    Ok(())
}

#[tokio::test]
async fn verifier_ambiguity_does_not_prompt_another_charge() -> StoreResult<()> {
    for mode in ["error", "panic", "declined"] {
        for idemp in [false, true] {
            let (m, p) = fixture(Arc::new(MemoryStore::new()), mode, idemp)?;
            let t = json!({"id":1});
            let c = m.issue(&t, &json!({}))?;
            let t1 = credential(&c, 1);
            let t2 = credential(&c, 2);
            let error = m.verify(&t1, &t, None).await.unwrap_err();
            let code = error.downcast_ref::<MppError>().unwrap().code;
            if mode == "declined" {
                assert_eq!(code, "verification_failed");
                assert!(m.verify(&t2, &t, None).await.is_ok());
                continue;
            }
            assert_eq!(code, "in_progress");
            assert!(m.verify(&t2, &t, None).await.is_err());
            let (a, b) = tokio::join!(m.verify(&t1, &t, None), m.verify(&t1, &t, None));
            assert_eq!(
                usize::from(a.is_ok()) + usize::from(b.is_ok()),
                usize::from(idemp)
            );
            assert_eq!(p.count.load(Ordering::Relaxed), 1 + usize::from(idemp));
        }
    }
    Ok(())
}

#[tokio::test]
async fn renew_extends_paid_records_and_recovery_keeps_receipt() -> StoreResult<()> {
    let clock = Arc::new(AtomicI64::new(1_700_000_000_000));
    let reader = clock.clone();
    let store = Arc::new(MemoryStore::with_clock(
        move || reader.load(Ordering::Relaxed),
        Duration::from_secs(60),
    ));
    let (mut m, p) = fixture(store, "ok", false)?;
    let reader = clock.clone();
    m.now = Arc::new(move || reader.load(Ordering::Relaxed));
    let t = json!({});
    let c = m.issue(&t, &t)?;
    let token = credential(&c, 1);
    let v = m.verify(&token, &t, None).await?;
    for _ in 0..40 {
        clock.fetch_add(10_000, Ordering::Relaxed);
        assert!(m.renew(&v).await?);
    }
    assert!(m.record(&v, &json!({"body":"test"})).await?);
    let recovered = m.verify(&token, &t, None).await?;
    assert_eq!(recovered["receipt"], v["receipt"]);
    assert_eq!(p.count.load(Ordering::Relaxed), 1);
    Ok(())
}
#[tokio::test]
async fn lease_recovery_fault_never_prompts_new_challenge() -> StoreResult<()> {
    for op in ["cas", "after_cas"] {
        let store = Arc::new(Flaky::default());
        let (m, p) = fixture(store.clone(), "ok", false)?;
        let t = json!({});
        let token = credential(&m.issue(&t, &t)?, 1);
        let v = m.verify(&token, &t, None).await?;
        assert!(m.fail(&v, "failed").await?);
        store.once(op, "mpp:outcome:");
        let w = match m.verify(&token, &t, None).await {
            Ok(w) => w,
            Err(e) => {
                let e = e.downcast_ref::<MppError>().unwrap();
                assert_eq!(e.code, "in_progress");
                assert_eq!(e.receipt.as_ref(), Some(&v["receipt"]));
                m.verify(&token, &t, None).await?
            }
        };
        store.checked();
        assert!(m.record(&w, &json!({})).await?);
        assert_eq!(p.count.load(Ordering::Relaxed), 1);
    }
    Ok(())
}
#[test]
fn malformed_realm_refused_at_configuration() {
    let provider = Arc::new(Service::default());
    assert!(
        Mpp::new(
            Arc::new(MemoryStore::new()),
            "bad|realm",
            "key",
            vec![provider],
            "test"
        )
        .is_err()
    );
}
#[tokio::test]
async fn browser_can_send_credentials_and_read_receipt() -> StoreResult<()> {
    let (_, g, _, _) = setup(true, Duration::from_secs(3))?;
    let req = Request::builder()
        .method("OPTIONS")
        .uri("/report")
        .header("origin", "https://shop.example")
        .header("access-control-request-method", "GET")
        .header(
            "access-control-request-headers",
            "authorization, payment-authorization",
        )
        .body(Body::empty())?;
    let r = g.handle(req).await;
    assert_eq!(
        r.headers()["access-control-allow-origin"],
        "https://shop.example"
    );
    assert!(
        r.headers()["access-control-allow-headers"]
            .to_str()?
            .to_ascii_lowercase()
            .contains("payment-authorization")
    );
    let r = send(&g, false, "").await;
    assert!(
        r.headers()["access-control-expose-headers"]
            .to_str()?
            .to_ascii_lowercase()
            .contains("payment-receipt")
    );
    Ok(())
}

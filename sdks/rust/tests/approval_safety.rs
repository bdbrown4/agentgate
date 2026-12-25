//! Isolated approval identities, cancellation, review display and failpoint coverage.
use agentgate_connect::{
    gateway::{approval::*, *},
    operations::hash_arguments,
    state::{StateStore, StoreResult},
};
use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::timeout;
mod support;
use support::Flaky;
const ROOT: &str = "https://shop.example";

fn user(name: &str) -> Principal {
    Principal {
        id: name.into(),
        name: name.into(),
        tenant: Some(if name == "outside" { "other" } else { "home" }.into()),
        anonymous: false,
        scopes: vec![],
    }
}
fn settings() -> ApprovalOptions {
    ApprovalOptions {
        pending_limit: 1,
        authenticate_approver: Some(Arc::new(|request, _| {
            Box::pin(async move {
                Ok(request
                    .headers
                    .get("x-reviewer")
                    .and_then(|v| v.to_str().ok())
                    .map(user))
            })
        })),
        describe: Some(Arc::new(|_, _| "Review \u{2066}this\u{2069}.".into())),
        ..Default::default()
    }
}
async fn submit(gate: &ApprovalGate, args: &Value) -> StoreResult<Value> {
    gate.check(&user("requester"), "ship", args, ApprovalCheck::default())
        .await
}
async fn page(
    g: &Arc<AgentGateway>,
    link: &str,
    who: &str,
    form: Option<&str>,
    headers: &[(&str, &str)],
) -> (u16, String) {
    let mut r = if form.is_some() {
        Request::post(link)
    } else {
        Request::get(link)
    };
    for &(k, v) in headers {
        r = r.header(k, v);
    }
    let r = r
        .header("x-reviewer", who)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(Body::from(form.unwrap_or_default().to_owned()))
        .unwrap();
    let response = g.handle(r).await;
    let status = response.status().as_u16();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}
fn token(s: &str) -> &str {
    s.split("name=\"csrf\" value=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap()
}

#[tokio::test]
async fn cross_tenant_reviews_are_hidden_and_only_the_reviewers_own_form_is_valid()
-> StoreResult<()> {
    let gate = Arc::new(ApprovalGate::new(Arc::new(Flaky::default()), settings())?);
    let g = Arc::new(AgentGateway::new(Options {
        approvals: Some(gate.clone()),
        ..Options::site("Fixture", ROOT)
    })?);
    let mut input = json!({"name":"cart\u{202e}.txt\u{200b}"});
    for _ in 0..66 {
        input = Value::Array(vec![input]);
    }
    let pending = submit(&gate, &input).await?;
    let link = pending["url"].as_str().unwrap();
    let absent = page(
        &g,
        &format!("{ROOT}/approvals/missing"),
        "outside",
        None,
        &[],
    )
    .await;
    assert_eq!(absent.0, 404);
    assert_eq!(page(&g, link, "outside", None, &[]).await, absent);
    let (_, other) = page(&g, link, "requester", None, &[]).await;
    let (status, review) = page(&g, link, "manager", None, &[]).await;
    assert_eq!(status, 200);
    assert!(review.contains("cart\\u202e.txt\\u200b") && review.contains("\\u2066this\\u2069"));
    assert_ne!(token(&review), token(&other));
    let wrong = format!("csrf={}&decision=approve", token(&other));
    assert_eq!(page(&g, link, "manager", Some(&wrong), &[]).await.0, 403);
    let valid = format!("csrf={}&decision=approve", token(&review));
    for (k, v) in [
        ("origin", "https://other.example"),
        ("origin", "null"),
        ("sec-fetch-site", "cross-site"),
        ("sec-fetch-site", "same-site"),
    ] {
        assert_eq!(
            page(&g, link, "manager", Some(&valid), &[(k, v)]).await.0,
            403
        );
    }
    assert_eq!(
        page(
            &g,
            link,
            "manager",
            Some(&valid),
            &[("origin", ROOT), ("sec-fetch-site", "same-origin")]
        )
        .await
        .0,
        200
    );
    assert_eq!(submit(&gate, &input).await?["kind"], "approved");
    Ok(())
}

#[tokio::test]
async fn integer_hashes_use_exact_digits_and_approval_interop_rejects_unsafe_inputs()
-> StoreResult<()> {
    let a = json!({"a":[9007199254740992_u64]});
    let b = json!({"a":[9007199254740993_u64]});
    assert_ne!(hash_arguments(&a), hash_arguments(&b));
    assert_eq!(hash_arguments(&json!(42.0)), hash_arguments(&json!(42)));
    let gate = ApprovalGate::new(Arc::new(Flaky::default()), settings())?;
    assert!(submit(&gate, &a).await.is_err());
    assert!(submit(&gate, &b).await.is_err());
    assert_eq!(
        submit(&gate, &json!(9007199254740991_u64)).await?["kind"],
        "pending"
    );
    Ok(())
}

#[tokio::test]
async fn disconnected_request_still_links_the_slot_and_audit_precedes_slot_cleanup()
-> StoreResult<()> {
    let store = Arc::new(Flaky::default());
    let events = Arc::new(Mutex::new(Vec::new()));
    let on_event = events.clone();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let opts = ApprovalOptions {
        on_event: Some(Arc::new(move |v| on_event.lock().unwrap().push(v))),
        on_request: Some(Arc::new(move |v| {
            tx.send(v.id).unwrap();
        })),
        ..settings()
    };
    let gate = Arc::new(ApprovalGate::new(store.clone(), opts)?);
    store.once("pause_after_add", "approval-pending:");
    let start = gate.clone();
    let waiter = tokio::spawn(async move { submit(&start, &json!({"n":1})).await });
    timeout(Duration::from_secs(2), store.paused.notified()).await?;
    waiter.abort();
    assert!(waiter.await.unwrap_err().is_cancelled());
    store.resume.notify_one();
    let id = timeout(Duration::from_secs(2), rx.recv()).await?.unwrap();
    assert_eq!(submit(&gate, &json!({"n":1})).await?["id"], id);
    store.once("pause_after_cas", "approval:");
    store.once("cas", "approval-pending:");
    let approve = gate.clone();
    let waiter =
        tokio::spawn(async move { approve.decide(&id, "approve", Some(&user("manager"))).await });
    timeout(Duration::from_secs(2), store.paused.notified()).await?;
    waiter.abort();
    assert!(waiter.await.unwrap_err().is_cancelled());
    store.resume.notify_one();
    timeout(Duration::from_secs(2), async {
        while store
            .get("approval-pending:requester")
            .await
            .unwrap()
            .unwrap()
            != json!({})
        {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    store.checked();
    assert_eq!(events.lock().unwrap().len(), 1);
    assert_eq!(submit(&gate, &json!({"n":1})).await?["kind"], "approved");
    assert_eq!(submit(&gate, &json!({"n":2})).await?["kind"], "pending");
    Ok(())
}

#[tokio::test]
async fn lost_slot_and_index_replies_never_strand_the_next_slot() -> StoreResult<()> {
    let store = Arc::new(Flaky::default());
    let gate = ApprovalGate::new(store.clone(), settings())?;
    store.once("after_add", "approval-pending:");
    assert!(submit(&gate, &json!(1)).await.is_err());
    store.once("after_add", "approval-match:");
    let pending = submit(&gate, &json!(2)).await?;
    assert_eq!(submit(&gate, &json!(2)).await?, pending);
    let id = pending["id"].as_str().unwrap();
    store.once("after_cas", "approval:");
    for _ in 0..3 {
        store.once("cas", "approval-pending:");
    }
    let saved = gate
        .decide(id, "deny", Some(&user("manager")))
        .await?
        .unwrap();
    assert_eq!(saved["status"], "denied");
    store.checked();
    assert_eq!(submit(&gate, &json!(2)).await?["kind"], "denied");
    Ok(())
}

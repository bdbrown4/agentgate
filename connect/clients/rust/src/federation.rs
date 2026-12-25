use super::*;
use agentgate_connect::gateway::{
    AgentOptions, ApiKey, GatewayError, Options, Principal, StateTaskStore,
    approval::{ApprovalGate, ApprovalOptions},
    federation::*,
    handler,
};
use axum::http::HeaderMap;
use std::sync::{
    Mutex,
    atomic::{AtomicUsize, Ordering::SeqCst},
};

pub async fn run(s: &SharedStore, c: &Value) -> StoreResult<Value> {
    let checks = Arc::new(AtomicUsize::new(0));
    let credentials = Arc::new(AtomicUsize::new(0));
    let events = Arc::new(Mutex::new(vec![]));
    let error = || json!({"invalid":true,"checks":checks.load(SeqCst),"credentials":credentials.load(SeqCst)});
    if c["action"] == "diff" {
        return Ok(
            compare_federation_inventories(&c["approved"], &c["candidate"])
                .unwrap_or_else(|_| error()),
        );
    }
    let mut opts = Options {
        required: c["required"] == true,
        a2a: AgentOptions {
            store: Some(Arc::new(StateTaskStore {
                store: s.clone(),
                ttl: None,
            })),
            scopes: serde_json::from_value(c["scopes"].clone()).unwrap_or_default(),
            ..Default::default()
        },
        ..Options::site("Federation", super::approval::SITE)
    };
    if c["fallback"] == true {
        opts.a2a.on_message = Some(handler(|_, _| async {
            Ok(
                json!({"kind":"message","role":"agent","messageId":"here","parts":[{"kind":"text","text":"local"}]}),
            )
        }))
    }
    if let Some(map) = c["surfaces"].as_object() {
        for (k, v) in map {
            if v == false {
                opts.disabled.push(k.clone())
            }
        }
    }
    if c["noIdentity"] != true {
        opts.keys = vec![
            ApiKey {
                key: "alice".into(),
                name: None,
                scopes: vec!["read".into(), "talk".into()],
            },
            ApiKey {
                key: "bob".into(),
                name: None,
                scopes: vec!["talk".into()],
            },
        ];
        if let Some(tenant) = c["tenant"].as_str() {
            // Keep Alice's synthetic static-key identity constant. Only the
            // tenant changes, so this test cannot pass on the owner id alone.
            let tenant = tenant.to_owned();
            opts.keys.retain(|key| key.key != "alice");
            opts.verify = Some(Arc::new(move |token, _| {
                let tenant = tenant.clone();
                Box::pin(async move {
                    Ok((token == "alice").then(|| Principal {
                        id: "key:2bd806c9".into(),
                        name: "key-2bd806c9".into(),
                        scopes: vec!["read".into(), "talk".into()],
                        anonymous: false,
                        tenant: Some(tenant),
                    }))
                })
            }));
        }
    }
    if c["approval"].is_array() {
        opts.approvals = Some(Arc::new(ApprovalGate::new(
            s.clone(),
            ApprovalOptions {
                require: serde_json::from_value(c["approval"].clone())?,
                ..Default::default()
            },
        )?));
    }
    let sources = |raw: &Value| {
        raw.as_array()
            .into_iter()
            .flatten()
            .map(|v| {
                let mut source = FederationSource::new(v.clone());
                if c["service"] == true {
                    let count = credentials.clone();
                    source.headers = Some(Arc::new(move || {
                        count.fetch_add(1, SeqCst);
                        Box::pin(async {
                            let mut h = HeaderMap::new();
                            for (name, value) in [
                                ("authorization", "Bearer operator"),
                                ("x-service", "gateway"),
                                ("cookie", "host-only"),
                                ("host", "no-site.invalid"),
                                ("mcp-session-id", "bogus"),
                                ("proxy-authorization", "private"),
                                ("mcp-name", "bogus"),
                                ("a2a-version", "bogus"),
                            ] {
                                h.insert(name, value.parse().unwrap());
                            }
                            Ok(h)
                        })
                    }));
                }
                source
            })
            .collect()
    };
    let queue = events.clone();
    let mut controls = FederationControls {
        allowed_origins: serde_json::from_value(c["origins"].clone()).unwrap_or_default(),
        enabled: c["enabled"].as_bool(),
        on_event: Some(Arc::new(move |v| queue.lock().unwrap().push(v))),
        check: None,
    };
    if let Some(value) = c["switch"].as_str() {
        let stop = c["stopAt"].as_u64().unwrap_or_default() as usize;
        let kind = value.to_string();
        let count = checks.clone();
        controls.check = Some(Arc::new(move || {
            let n = count.fetch_add(1, SeqCst) + 1;
            let permitted = if kind == "error" {
                Err(GatewayError::internal("host only"))
            } else {
                Ok(kind != "stop" || n <= stop)
            };
            Box::pin(async move { permitted })
        }));
    }
    let mut f = FederationOptions {
        mcp: sources(&c["mcp"]),
        a2a: sources(&c["a2a"]),
        store: Some(s.clone()),
        controls,
        inventory: None,
    };
    if c["action"] == "plan" {
        return Ok(plan_federation(&opts, &f, &c["review"]).unwrap_or_else(|_| error()));
    }
    let inv = FederationInventory::new(&c["review"])?;
    f.inventory = Some(inv.clone());
    let mut out = match create_federated_gateway(opts, f).await {
        Ok(g) => {
            let g = Arc::new(g);
            let mut rows = vec![];
            for request in c["requests"].as_array().into_iter().flatten() {
                rows.push(super::approval::exchange_shared(g.clone(), request).await?);
            }
            json!({"plan":inv.plan()?,"replies":rows})
        }
        Err(_) => {
            if inv.snapshot().is_err() {
                return Ok(error());
            }
            json!({"invalid":true})
        }
    };
    tokio::time::sleep(Duration::from_millis(c["settleMs"].as_u64().unwrap_or(8))).await;
    out["checks"] = json!(checks.load(SeqCst));
    out["credentials"] = json!(credentials.load(SeqCst));
    out["events"] = json!(events.lock().unwrap().clone());
    out["snapshot"] = inv.snapshot()?;
    out["summary"] = inv.summary()?;
    Ok(out)
}

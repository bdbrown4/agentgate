use super::*;
use agentgate_connect::gateway::{ApiKey, ucp::*};
use std::collections::HashMap;
use std::sync::Mutex;
pub async fn run(_: &SharedStore, c: &Value) -> StoreResult<Value> {
    if c["action"] == "platform" {
        return Ok(ucp_catalog_platform());
    }
    let events = Arc::new(Mutex::new(Vec::<Value>::new()));
    let mode = text(c, "mode").to_string();
    let omit = text(c, "omit");
    let mut opts = UcpOptions {
        site: c["site"].as_str().unwrap_or(super::approval::SITE).into(),
        platforms: c["platforms"].clone(),
        payment_handlers: c.get("handlers").cloned(),
        ..Default::default()
    };
    if c["auth"] == true {
        opts.mcp_auth = UcpAuth {
            required: true,
            keys: vec![ApiKey {
                key: "fixture".into(),
                name: None,
                scopes: vec![],
            }],
            ..Default::default()
        }
    }
    if c["catalog"] == true {
        let trace = events.clone();
        let snapshot = c["products"].clone();
        opts.catalog = Some(Arc::new(move |q, _| {
            let req = q.map_or_else(|| json!({}), |v| json!({"query":v}));
            trace
                .lock()
                .unwrap()
                .push(json!({"step":"catalog","request":req}));
            let data = snapshot.clone();
            Box::pin(async move { Ok(data) })
        }));
    }
    let trace = events.clone();
    let case = mode.clone();
    let authorize: UcpAuthorize = Arc::new(move |q| {
        let mut item = json!({"step":"authorize","operation":q.operation,"method":q.method.as_str(),"bytes":q.raw_body.len(),
             "platform":q.platform,"transport":q.transport,"url":q.url,"body":q.body,"signature":q.headers.get("signature").and_then(|v|v.to_str().ok())});
        if let Some(id) = &q.id {
            item["id"] = json!(id)
        }
        if let Some(key) = &q.idempotency_key {
            item["key"] = json!(key)
        }
        trace.lock().unwrap().push(item);
        match case.as_str() {
            "raw" => q.raw_body = "changed".into(),
            "tamper" => q.body["changed"] = json!(true),
            _ => (),
        }
        let allow = case != "deny";
        Box::pin(async move { Ok(allow.then(|| "alice".to_owned())) })
    });
    let trace = events.clone();
    let case = mode.clone();
    let state = c["outputs"].clone();
    let merchant: UcpHandler = Arc::new(move |q| {
        let mut event = json!({"step":q.operation,"body":q.body,"principal":q.principal});
        if let Some(v) = q.approved_checkout {
            event["approved"] = v
        }
        trace.lock().unwrap().push(event);
        let result = match case.as_str() {
            "merchantError" => Err(UcpError::internal()),
            "publicError" => Err(UcpError::public(409, "out_of_stock", "Item unavailable")),
            _ => Ok(state[&q.operation].clone()),
        };
        Box::pin(async move { result })
    });
    let trace = events.clone();
    let case = mode.clone();
    let approve: UcpConsent = Arc::new(move |q, terms| {
        trace
            .lock()
            .unwrap()
            .push(json!({"step":"consent","id":terms["id"],"principal":q.principal}));
        if case == "mutateTerms" {
            terms["currency"] = json!("JPY")
        }
        if case == "mutateInput" {
            q.body["changed"] = json!(true)
        }
        let allow = case != "noConsent";
        Box::pin(async move { Ok(allow) })
    });
    let deferred = Arc::new(Mutex::new(None::<UcpRun>));
    let later = deferred.clone();
    let trace = events.clone();
    let case = mode.clone();
    let replay = c["replay"].clone();
    let saved = Arc::new(Mutex::new(HashMap::<String, (Value, Value)>::new()));
    let journal: UcpJournal = Arc::new(move |key, write| {
        trace
            .lock()
            .unwrap()
            .push(json!({"step":"journal","key":key}));
        if case == "late" {
            *later.lock().unwrap() = Some(write.clone());
        }
        let (case, saved, replay) = (case.clone(), saved.clone(), replay.clone());
        Box::pin(async move {
            if matches!(case.as_str(), "late" | "replay") {
                return Ok(replay);
            }
            let k = text(&key, "idempotencyKey");
            if let Some((prev, v)) = saved.lock().unwrap().get(k) {
                if prev != &key["fingerprint"] {
                    return Err(UcpError::public(409, "conflict", "Replay conflict"));
                }
                return Ok(v.clone());
            }
            let value = if case == "double" {
                tokio::join!(write(), write()).0?
            } else {
                write().await?
            };
            saved
                .lock()
                .unwrap()
                .insert(k.into(), (key["fingerprint"].clone(), value.clone()));
            Ok(value)
        })
    });
    let full = UcpResource {
        create: Some(merchant.clone()),
        get: Some(merchant.clone()),
        update: Some(merchant.clone()),
        cancel: Some(merchant.clone()),
        complete: Some(merchant.clone()),
    };
    let config = UcpCommerce {
        authorize: (omit != "authorize").then_some(authorize),
        approve_completion: (omit != "approveCompletion").then_some(approve),
        execute_once: (omit != "executeOnce").then_some(journal),
        checkout: (c["checkout"] == true).then(|| full.clone()),
        cart: match text(c, "cart") {
            "full" => Some(full.clone()),
            "handoff" | "partial" => Some(UcpResource {
                create: Some(merchant.clone()),
                get: (c["cart"] == "partial").then(|| merchant.clone()),
                ..Default::default()
            }),
            _ => None,
        },
        order: (c["order"] == true).then_some(UcpResource {
            get: Some(merchant),
            ..Default::default()
        }),
    };
    if config.cart.is_some()
        || config.checkout.is_some()
        || config.order.is_some()
        || c["emptyCommerce"] == true
    {
        opts.commerce = Some(config)
    }
    let Ok(g) = create_ucp_gateway(opts) else {
        return Ok(json!({"invalid":true}));
    };
    let mut replies = vec![];
    for r in c["requests"].as_array().unwrap() {
        replies.push(super::approval::exchange_using(r, |req| g.handle(req)).await?)
    }
    let late = deferred.lock().unwrap().take();
    if let Some(write) = late {
        let kind = if write().await.is_err() {
            "closed"
        } else {
            "unexpected"
        };
        events.lock().unwrap().push(json!({"step":kind}));
    }
    Ok(json!({"events":*events.lock().unwrap(),"replies":replies}))
}

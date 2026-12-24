use super::*;
use agentgate_connect::gateway::{
    AgentCounter, AgentGateway, CounterOptions, Guides, Options, PublicDocumentOptions,
};
use axum::{
    body::{Body, to_bytes},
    http::{HeaderMap, HeaderName, Method, Request, Response},
};
use std::sync::Mutex;
fn fields(h: &HeaderMap) -> Value {
    Value::Object(
        h.iter()
            .map(|(k, v)| (k.to_string(), json!(v.to_str().unwrap())))
            .collect(),
    )
}
fn strings(v: &Value) -> Vec<String> {
    serde_json::from_value(v.clone()).unwrap_or_default()
}
pub async fn run(_store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let invalid = json!({"invalid":true});
    if c["action"] == "count" {
        let events = Arc::new(Mutex::new(vec![]));
        let target = events.clone();
        let broken = c["broken"] == true;
        let Ok(counter) = AgentCounter::new(CounterOptions {
            base_path: text(c, "basePath").into(),
            domain_root: c["domainRoot"] == true,
            hours: Some(c["hours"].as_u64().unwrap() as u8),
            on_count: Some(Arc::new(move |v| {
                target.lock().unwrap().push(v);
                if broken {
                    panic!("offline")
                }
            })),
        }) else {
            return Ok(invalid);
        };
        let mut reqs = vec![];
        for r in c["requests"].as_array().unwrap() {
            reqs.push(
                Request::builder()
                    .method(r[0].as_str().unwrap())
                    .uri(r[1].as_str().unwrap())
                    .header("x-api-key", "private")
                    .body(Body::empty())?,
            );
        }
        for row in c["calls"].as_array().unwrap() {
            let i = row[0].as_u64().unwrap() as usize;
            let status = row[1].as_u64().unwrap() as u16;
            if let Some(o) = row[2].as_u64() {
                let [req, original] = reqs.get_disjoint_mut([i, o as usize]).unwrap();
                counter.record(req, status, Some(original), row[3] == true)
            } else {
                counter.record(&mut reqs[i], status, None, row[3] == true)
            }
        }
        return Ok(json!({"events":*events.lock().unwrap(),"snapshot":counter.snapshot()}));
    }
    let mut g = AgentGateway::new(Options {
        base_path: "/api".into(),
        disabled: strings(&c["off"]),
        guides: Guides {
            agents: true,
            agents_markdown: true,
            ..Default::default()
        },
        ..Options::site("Bakery", approval::SITE)
    })?;
    if c["custom"] == true {
        g.route(Method::GET, "/llms.txt", false, |_, _, _| async {
            Response::new(Body::from("secret"))
        })?;
    }
    let seen = Arc::new(Mutex::new(Value::Null));
    let mut options = PublicDocumentOptions {
        documents: strings(&c["documents"]),
        origins: strings(&c["origins"]),
        signals: serde_json::from_value(c["signals"].clone())?,
        render: None,
    };
    if c["render"] == true {
        let captured = seen.clone();
        let extra = c["extra"].clone();
        options.render = Some(Arc::new(move |req| {
            *captured.lock().unwrap() = json!({"method":req.method().as_str(),"url":req.uri().to_string(),"headers":fields(req.headers())});
            let mut out = Response::new(Body::from("static"));
            if let Some(h) = extra.as_object() {
                for (k, v) in h {
                    out.headers_mut().insert(
                        HeaderName::from_bytes(k.as_bytes()).unwrap(),
                        v.as_str().unwrap().parse().unwrap(),
                    );
                }
            }
            Box::pin(async move { out })
        }));
    }
    let Ok(handler) = Arc::new(g).public_document_handler(options) else {
        return Ok(invalid);
    };
    let mut req = Request::builder()
        .method(text(c, "method"))
        .uri(text(c, "path"));
    for (k, v) in c["headers"].as_object().unwrap() {
        req = req.header(k, v.as_str().unwrap())
    }
    let Some(reply) = handler.handle(&req.body(Body::empty())?).await else {
        return Ok(json!({"skip":true}));
    };
    let (parts, body) = reply.into_parts();
    Ok(
        json!({"status":parts.status.as_u16(),"headers":fields(&parts.headers),"body":!to_bytes(body,4*1024*1024).await?.is_empty(),"seen":*seen.lock().unwrap()}),
    )
}

use super::*;
use agentgate_connect::gateway::{AgentGateway, AgentOptions, ApiKey, Guides, Options};
use axum::{
    http::Method,
    response::{IntoResponse, Response},
};

fn render(label: &'static str) -> Response {
    ([("x-renderer", label)], label).into_response()
}

pub async fn run(_: &SharedStore, c: &Value) -> StoreResult<Value> {
    let mut g = AgentGateway::new(Options {
        description: text(c, "description").into(),
        server_name: text(&c["server"], "name").into(),
        version: text(&c["server"], "version").into(),
        instructions: text(c, "instructions").into(),
        extra_versions: serde_json::from_value(c["versions"].clone()).unwrap_or_default(),
        a2a: AgentOptions {
            skills: serde_json::from_value(c["skills"].clone()).unwrap_or_default(),
            ..Default::default()
        },
        guides: Guides {
            agents: true,
            agents_markdown: true,
            llms_txt: c["rich"] == true,
            tokens: c["counter"] == true,
            count_tokens: if c["counter"] == "bytes" {
                Some(Arc::new(|body| body.len() as i64 + 7))
            } else if let Some(n) = c["counter"].as_i64() {
                Some(Arc::new(move |_| n))
            } else {
                None
            },
            ..Default::default()
        },
        base_path: "/api".into(),
        origins: serde_json::from_value(c["origins"].clone())?,
        allow_private_network: c["private"] == true,
        required: true,
        keys: vec![ApiKey {
            key: "read".into(),
            name: None,
            scopes: vec!["*".into()],
        }],
        ..Options::site(c["siteName"].as_str().unwrap_or("Routes"), approval::SITE)
    })?;
    g.route(Method::GET, "/stock/*", false, |_, _, _| async {
        render("first")
    })?
    .document("/stock/today", false, |_, _, _| async {
        render("shadowed")
    })?
    .document("/notice/", false, |_, _, _| async { render("shared") })?
    .document("/report", true, |_, _, _| async { render("private") })?
    .route(
        Method::from_bytes(b"ANY")?,
        "/v1/*",
        false,
        |_, _, _| async { render("any") },
    )?;
    let g = Arc::new(g);
    let mut paths = vec![];
    for path in c["paths"].as_array().unwrap() {
        let p = path.as_str().unwrap();
        paths.push([g.matches_path(p), g.is_document(p)]);
    }
    let mut replies = vec![];
    for item in c["requests"].as_array().unwrap() {
        replies.push(approval::exchange_shared(g.clone(), item).await?)
    }
    Ok(json!({"paths":paths,"replies":replies}))
}

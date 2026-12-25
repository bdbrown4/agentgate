use super::*;
use agentgate_connect::gateway::{
    AgentGateway, ApiKey, GatewayError, Options,
    approval::{ApprovalGate, ApprovalOptions},
    openapi::*,
};

pub async fn run(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let implicit = c["implicit"] == true;
    let mut options = OpenApiOptions {
        base_url: Some(text(c, "endpoint").into()),
        filter: Some(Arc::new(|o| o.operation_id.as_deref() != Some("omit"))),
        headers: Some(Arc::new(|_| [("X-Host-Code".into(), "host".into())].into())),
        upstream_auth: Some(Arc::new(|| {
            Box::pin(async { Ok("Bearer service-test".into()) })
        })),
        public: Some(Arc::new(move |_| !implicit)),
        include_sensitive_headers: c["sensitive"] == true,
        scopes: Some(Arc::new(|op| {
            if matches!(op.operation_id.as_deref(), Some("private" | "create")) {
                vec!["api".into()]
            } else {
                vec![]
            }
        })),
        require_approval: Some(Arc::new(|o| o.method == "delete")),
        ..Default::default()
    };
    if c["rename"] == true {
        options.name = Some(Arc::new(|o| {
            format!("new!{}", o.operation_id.as_deref().unwrap_or("daily"))
        }))
    }
    let tools = if c["raw"] == true {
        import_text(
            &c["doc"].to_string(),
            |raw| serde_json::from_str(raw).map_err(|_| GatewayError::internal("Invalid JSON")),
            options,
        )
    } else {
        import_openapi_tools(&c["doc"], options)
    };
    let Ok(tools) = tools else {
        return Ok(json!({"invalid":true}));
    };
    let mut g = AgentGateway::new(Options {
        keys: vec![ApiKey {
            key: "agent-key".into(),
            name: None,
            scopes: vec!["api".into()],
        }],
        approvals: Some(Arc::new(ApprovalGate::new(
            store.clone(),
            ApprovalOptions::default(),
        )?)),
        ..Options::site("Import", super::approval::SITE)
    })?;
    for t in tools {
        if t.register(&mut g).is_err() {
            return Ok(json!({"invalid":true}));
        }
    }
    super::approval::exchange(g, c).await
}

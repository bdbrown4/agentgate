use super::*;

use super::approval::{SITE, exchange_shared};
use agentgate_connect::{
    gateway::{AgentGateway, Options, Principal, approval::*},
    payments::*,
};

fn user(key: &str) -> Option<Principal> {
    let who = if key == "bob" { "bob" } else { "alice" };
    let scopes = match key {
        "viewer" => vec!["payments:read".to_owned()],
        "alice" | "bob" => vec!["payments:pay".to_owned()],
        "denied" => vec![],
        _ => return None,
    };
    Some(Principal {
        id: who.into(),
        name: who.into(),
        tenant: None,
        anonymous: false,
        scopes,
    })
}
pub async fn run(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let sandbox = Arc::new(SandboxMethod::new(
        c.get("behaviors")
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()?
            .unwrap_or_default(),
    ));
    let mut engine = PaymentsEngine::new(store.clone(), vec![sandbox.clone()]);
    if c["approvals"] == true {
        engine.approvals = Some(Arc::new(ApprovalGate::new(
            store.clone(),
            ApprovalOptions {
                url: Some(Arc::new(|id| format!("{SITE}/consent/{id}"))),
                ..ApprovalOptions::default()
            },
        )?))
    }
    let mut g = AgentGateway::new(Options {
        base_path: "/api".into(),
        required: true,
        authenticators: vec![Arc::new(|key, _| Box::pin(async move { Ok(user(&key)) }))],
        ..Options::site("Merchant", SITE)
    })?;
    let usd = MoneyFormat::new("USD", 2, None)?;
    let mut merchant = SandboxAcpMerchant::new(
        [
            (
                "tea".to_string(),
                ("Tea".to_string(), Money::new(125, usd.clone())?),
            ),
            (
                "bread".to_string(),
                ("Bread".to_string(), Money::new(460, usd.clone())?),
            ),
        ]
        .into(),
        "USD",
        Some(Money::new(100, usd)?),
        Some("test-only"),
    )?;
    merchant.name = "Local shop".into();
    merchant.signer = Some(Arc::new(|t| {
        Ok(format!(
            "test-{}-{}",
            t["id"].as_str().unwrap(),
            t["revision"]
        ))
    }));
    let token = merchant.issue_token(
        c["tokenOwner"].as_str().unwrap_or("alice"),
        c["tokenSession"].as_str(),
    )?;
    let mut surface = AcpSurface::new(Arc::new(engine), Arc::new(merchant), store.clone());
    surface.method = Some(Arc::new(|_| Some("sandbox".into())));
    let clock = c["clock"].as_i64().unwrap();
    surface.now = Arc::new(move || clock);
    surface.mount(&mut g)?;
    let g = Arc::new(g);
    let mut req = c.clone();
    if let Some(v) = c["body"].as_str() {
        req["body"] = json!(v.replace("TEST_TOKEN", &token))
    }
    let mut r = exchange_shared(g.clone(), &req).await?;
    if c["repeat"] == true {
        r["repeated"] = exchange_shared(g, &req).await?;
    }
    if r.to_string().contains(&token) {
        return Err("token in response".into());
    }
    r["dispatches"] = json!(sandbox.dispatches().len());
    r["captures"] = json!(sandbox.captures());
    Ok(r)
}

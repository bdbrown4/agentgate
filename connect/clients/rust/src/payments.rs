use super::*;

use super::approval::{SITE, exchange_shared};
use agentgate_connect::{
    gateway::{AgentGateway, Options, Principal, approval::*},
    payments::*,
    policy::{PolicyRule, ToolPolicy},
};
fn user(name: &str) -> Principal {
    let scopes = match name {
        "buyer" => vec!["payments:pay".into()],
        "viewer" => vec!["payments:read".into()],
        _ => vec!["payments:read".into(), "payments:pay".into()],
    };
    Principal {
        id: name.into(),
        name: name.into(),
        scopes,
        anonymous: false,
        tenant: None,
    }
}
pub async fn run(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let method = Arc::new(SandboxMethod::new(
        c.get("behaviors")
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()?
            .unwrap_or_default(),
    ));
    let budget = Arc::new(SpendBudget::new(
        store.clone(),
        serde_json::from_value(c["limits"].clone())?,
    ));
    let mut pay = PaymentsEngine::new(store.clone(), vec![method.clone()]);
    pay.budget = Some(budget.clone());
    if let Some(rule) = c.get("rule") {
        pay.policy = Some(Arc::new(ToolPolicy::new([serde_json::from_value::<
            PolicyRule,
        >(rule.clone())?])))
    }
    if c["approvals"] == true {
        pay.approvals = Some(Arc::new(ApprovalGate::new(
            store.clone(),
            ApprovalOptions {
                url: Some(Arc::new(|id| format!("{SITE}/consent/{id}"))),
                ..ApprovalOptions::default()
            },
        )?))
    }
    let engine = Arc::new(pay);
    let mut g =
        AgentGateway::new(Options {
            base_path: "/api".into(),
            authenticators: vec![Arc::new(|key, _| {
                Box::pin(async move {
                    Ok(matches!(key.as_str(), "alice" | "bob" | "viewer" | "buyer")
                        .then(|| user(&key)))
                })
            })],
            ..Options::site("Merchant", SITE)
        })?;
    let unit = Money::new(125, MoneyFormat::new("USD", 2, None)?)?;
    PaymentsSurface::new(
        engine.clone(),
        "Café 🥐",
        Arc::new(CatalogPrice {
            entries: [("茶".into(), unit)].into(),
            revision: "v7".into(),
        }),
    )
    .mount(&mut g)?;
    let g = Arc::new(g);
    let mut steps = vec![];
    let mut id = String::new();
    let mut approval = String::new();
    for s in c["steps"].as_array().ok_or("steps")? {
        let result = match text(s, "action") {
            "pay" => {
                let r = engine.pay(&user(text(s, "caller")), &s["input"]).await?;
                if let Some(x) = r["operationId"]
                    .as_str()
                    .or(r["receipt"]["operationId"].as_str())
                {
                    id = x.to_owned()
                }
                if let Some(x) = r["approvalId"].as_str() {
                    approval = x.to_owned()
                }
                r
            }
            "reconcile" => engine.reconcile(s["id"].as_str().unwrap_or(&id)).await?,
            "decide" => engine
                .approvals
                .as_ref()
                .ok_or("gate")?
                .decide(&approval, text(s, "decision"), Some(&user("reviewer")))
                .await?
                .ok_or("no decision")?["status"]
                .clone(),
            "http" => {
                let r = exchange_shared(g.clone(), s).await?;
                json!({"status":r["status"],"body":serde_json::from_str::<Value>(text(&r,"body"))?})
            }
            _ => return Err("unknown step".into()),
        };
        steps.push(result);
    }
    Ok(
        json!({"steps":steps,"captures":method.captures(),"dispatches":method.dispatches(),"total":budget.window_total("USD").await?}),
    )
}

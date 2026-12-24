use super::*;
use agentgate_connect::{gateway::Principal, policy::*};
pub async fn run(_s: &SharedStore, c: &Value) -> StoreResult<Value> {
    let rules: Vec<PolicyRule> = serde_json::from_value(c["rules"].clone())?;
    let mut p = ToolPolicy::new(rules);
    p.is_read_only = Some(Arc::new(|name| name == "read"));
    p.default_effect = serde_json::from_value(c["fallback"].clone())?;
    let mut previous = None;
    let mut out = vec![];
    for step in c["steps"].as_array().ok_or("bad steps")? {
        let who = Principal {
            id: text(step, "caller").into(),
            name: "test".into(),
            anonymous: false,
            scopes: serde_json::from_value(step["scopes"].clone())?,
            tenant: None,
        };
        let tool = text(step, "tool");
        let item = match text(step, "op") {
            "pause" => {
                p.pause();
                json!(p.paused())
            }
            "resume" => {
                p.resume();
                json!(p.paused())
            }
            "revoke" => json!(p.revoke(Some(tool))),
            "add" => {
                p.add_rule(serde_json::from_value(step["rule"].clone())?);
                json!(p.rules().len())
            }
            "consume" => json!(p.consume(tool, &who, previous.as_ref())),
            name => {
                let d = if name == "authorize" {
                    p.authorize(tool, &who)
                } else {
                    p.decide(tool, &who)
                };
                previous = d.rule;
                json!([d.effect, d.reason, d.consumed])
            }
        };
        out.push(item);
    }
    Ok(Value::Array(out))
}

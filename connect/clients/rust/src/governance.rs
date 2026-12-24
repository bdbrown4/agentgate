use super::*;
use agentgate_connect::gateway::{
    AgentGateway, AgentOptions, ApiKey, Call, GatewayResult, Options, RateLimiter,
    approval::{ApprovalGate, ApprovalOptions},
    governance::*,
    handler,
};
async fn unavailable(_: Value, _: Call) -> GatewayResult {
    panic!("unexpected callback")
}
pub async fn run(s: &SharedStore, c: &Value) -> StoreResult<Value> {
    if c["action"] == "read" {
        let result = if c.get("next").is_some() {
            compare_governance_reports(&c["report"], &c["next"])
        } else {
            summarize_governance_report(&c["report"])
        };
        return Ok(result.unwrap_or(Value::Null));
    }
    let mode = text(c, "mode");
    let l = &c["labels"];
    let opts = Options::site("Policy", super::approval::SITE);
    let count = GovernanceCounter::default();
    let g = if mode == "empty" {
        AgentGateway::new(opts)?
    } else {
        for kind in [
            "request",
            "tool_call",
            "approval",
            "a2a_message",
            "tool_call",
            "unrelated",
        ] {
            count.on_event(&json!({"type":kind,"agent":"do-not-log-this"}));
        }
        let mut approval = ApprovalOptions {
            ttl: Duration::from_secs(45),
            separate_requester: true,
            ..Default::default()
        };
        match mode {
            "dynamic" => approval.required = Some(Arc::new(|_, _| panic!("executed matcher"))),
            "all" => approval.require = vec!["*".into()],
            _ => approval.require = vec!["reserve".into()],
        }
        let g = AgentGateway::new(Options {
            on_event: Some(count.handler()),
            required: true,
            keys: vec![ApiKey {
                key: "do-not-log-this".into(),
                name: None,
                scopes: vec![],
            }],
            allow_implicit_policy: mode == "legacy",
            origins: vec![
                "*".into(),
                "https://reader.example".into(),
                "https://buyer.example".into(),
            ],
            allow_private_network: true,
            allowed_hosts: vec!["mirror.example".into(), "proxy.example:8443".into()],
            approvals: Some(Arc::new(ApprovalGate::new(s.clone(), approval)?)),
            quota: Some(Arc::new(
                RateLimiter::new(20, Duration::from_secs(30))?
                    .with_store(s.clone())
                    .trust_proxy(true),
            )),
            before: Some(handler(unavailable)),
            after: Some(handler(unavailable)),
            a2a: AgentOptions {
                scopes: vec!["tasks".into()],
                ..Default::default()
            },
            ..opts
        })?;
        g.use_named("shop","",|api|{
 api.tool(json!({"name":"reserve","scopes":["shop:write","do-not-log-this secret"],"title":"do-not-log-this 🍞"}),unavailable)?;
 api.tool(json!({"name":"quote","public":true,"annotations":{"readOnlyHint":true,"title":"Price"}}),unavailable)?;
 api.tool(json!({"name":"mail","public":true,"requiresApproval":true}),unavailable)?;
 if mode=="legacy"{api.tool(json!({"name":"old"}),unavailable)?;}
 api.resource(json!({"uri":"doc://do-not-log-this","name":"Manual","scopes":["docs"]}),unavailable)?;
 api.prompt(json!({"name":"browse"}),unavailable)?;
 api.skill(json!({"id":"suggest","name":"Suggest","description":"Suggest an item."}))?;
 Ok(())})?;
        g
    };
    let activity = (mode != "empty").then(|| count.snapshot());
    Ok(g.build_governance_report(
        text(l, "deployment"),
        text(l, "release"),
        l["declarations"].as_array().unwrap(),
        activity.as_ref(),
    )?)
}

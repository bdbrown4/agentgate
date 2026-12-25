use super::*;
use agentgate_connect::gateway::{
    approval::{ApprovalGate, ApprovalOptions},
    *,
};
fn facts(v: &Value) -> Vec<(String, String)> {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|f| (text(f, "title").into(), text(f, "body").into()))
        .collect()
}
pub async fn run(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let o = &c["guides"];
    let off: Vec<String> = serde_json::from_value(c["off"].clone())?;
    let hosted = !off.iter().any(|s| s == "llmsTxt");
    let mut g = AgentGateway::new(Options {
        description: text(c, "description").into(),
        base_path: text(c, "basePath").into(),
        disabled: off,
        required: c["required"] == true,
        keys: vec![ApiKey {
            key: "test".into(),
            name: None,
            scopes: vec!["admin".into()],
        }],
        approvals: Some(Arc::new(ApprovalGate::new(
            store.clone(),
            ApprovalOptions::default(),
        )?)),
        guides: Guides {
            agents: o["agents"] == true,
            agents_markdown: o["agentsMarkdown"] == true,
            llms_txt: o["llmsTxt"] == true,
            facts: facts(&o["facts"]),
            ..Default::default()
        },
        ..Options::site(text(c, "name"), super::approval::SITE)
    })?;
    for tool in c["tools"].as_array().unwrap() {
        g.tool(tool.clone(), |_, _| async { panic!("no tools") })?;
    }
    let d = g.public_description(&facts(&c["extraFacts"]));
    let m = &c["minimal"];
    let names = g
        .visible("tools", &Principal::guest(""))
        .into_iter()
        .map(|t| t["name"].clone())
        .collect::<Vec<_>>();
    let map: Vec<GuideLink> = serde_json::from_value(m["links"].clone()).unwrap_or_default();
    Ok(
        json!({"description":d,"visible":names,"page":render_agents_page(&d),"markdown":render_agents_markdown(&d),
        "guide":render_llms_txt_guide(&d),"minimal":render_llms_txt(text(m,"name"),text(m,"description"),&map),
        "hosted":hosted.then(||g.agents_markdown(true))}),
    )
}

use super::*;
use agentgate_connect::gateway::{AgentGateway, ApiKey, GatewayResult, Options};

async fn replies(g: &Arc<AgentGateway>, c: &Value) -> StoreResult<Value> {
    let mut rows = vec![];
    for req in c["requests"].as_array().unwrap() {
        rows.push(super::approval::exchange_shared(g.clone(), req).await?)
    }
    Ok(json!(rows))
}
pub async fn run(_: &SharedStore, c: &Value) -> StoreResult<Value> {
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = events.clone();
    let g = Arc::new(AgentGateway::new(Options {
        on_event: Some(Arc::new(move |v| log.lock().unwrap().push(v))),
        keys: vec![ApiKey {
            key: "trusted".into(),
            name: None,
            scopes: vec!["read".into()],
        }],
        ..Options::site("Plugins", super::approval::SITE)
    })?);
    let prefix = text(c, "prefix");
    let key = if prefix.is_empty() {
        "list".into()
    } else {
        format!("{prefix}__list")
    };
    let reg = g.provider("tools");
    let mut r = json!({"before":replies(&g,c).await?});
    let mut rev = vec![reg.revision()];
    let add = |owner: &str, scoped: bool, more: bool, implicit: bool| -> GatewayResult<()> {
        g.use_named(owner, prefix, |api| {
            let mut descriptor = json!({"name":"list"});
            if scoped {
                descriptor["scopes"] = json!(["read"])
            } else if !implicit {
                descriptor["public"] = true.into()
            }
            api.tool(descriptor, move |_, _| async move {
                Ok(json!({"content":[{"type":"text","text":if scoped{"new"}else{"old"}}]}))
            })?;
            if more {
                api.resource(json!({"uri":"shop://menu","name":"Menu"}), |_, _| async {
                    Ok(json!({"contents":[]}))
                })?;
                api.prompt(json!({"name":"browse"}), |_, _| async {
                    Ok(json!({"messages":[]}))
                })?;
                api.skill(
                    json!({"id":"suggest","name":"Suggest","description":"Suggest an item."}),
                )?;
            }
            Ok(())
        })
    };
    add("catalog", false, true, false)?;
    r["duplicate"] = json!(
        add("conflict", false, false, false)
            .err()
            .and_then(|e| e.conflict)
            .is_some_and(|e| e.existing_owner == "catalog" && e.new_owner == "conflict")
    );
    r["open"] = replies(&g, c).await?;
    let mut owners = vec![];
    for (kind, field) in [
        ("tools", "name"),
        ("prompts", "name"),
        ("resources", "uri"),
        ("skills", "id"),
    ] {
        let p = g.provider(kind);
        owners.push(p.owner_of(text(&p.list()[0], field)))
    }
    r["owners"] = json!(owners);
    rev.push(reg.revision());
    r["removed"] = g.unregister("tools", &key).into();
    r["missing"] = g.unregister("tools", &key).into();
    r["blocked"] = add("unclassified", false, false, true).is_err().into();
    r["deleted"] = replies(&g, c).await?;
    rev.push(reg.revision());
    add("private", true, false, false)?;
    reg.get(&key).unwrap()["scopes"] = json!([]);
    r["scoped"] = replies(&g, c).await?;
    rev.push(reg.revision());
    r["revisions"] = json!(rev);
    r["events"] = json!(events.lock().unwrap().clone());
    Ok(r)
}

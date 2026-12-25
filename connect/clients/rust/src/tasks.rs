use super::*;
use crate::approval::{SITE, exchange};
use agentgate_connect::gateway::*;

pub async fn run(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    match c["action"].as_str() {
        Some("reply") => {
            let modes: Vec<String> = serde_json::from_value(c["modes"].clone()).unwrap_or_default();
            return Ok(
                json!({"modes":a2a_reply_modes(&modes),"parts":a2a_reply_parts(&c["value"],&modes)}),
            );
        }
        Some("evict") => {
            let mem = MemoryTaskStore::new(2);
            for id in ["a", "b", "a", "c"] {
                mem.set(json!({"id":id})).await?
            }
            let mut retained = vec![];
            for id in ["a", "b", "c"] {
                retained.push(mem.get(id).await?.is_some())
            }
            return Ok(json!(retained));
        }
        _ => {}
    }
    let saved = StateTaskStore {
        store: store.clone(),
        ttl: c["ttlMs"].as_u64().map(Duration::from_millis),
    };
    let event = c["event"].clone();
    let g = AgentGateway::new(Options {
        required: c["allowAnonymous"] != true,
        keys: ["alice", "bob"]
            .into_iter()
            .map(|k| ApiKey {
                key: k.into(),
                name: None,
                scopes: vec![if k == "alice" { "talk" } else { "*" }.into()],
            })
            .collect(),
        a2a: AgentOptions {
            scopes: serde_json::from_value(c["scopes"].clone()).unwrap_or_default(),
            store: Some(Arc::new(saved)),
            on_message: Some(handler(move |_, _| {
                let value = event.clone();
                async move { Ok(value) }
            })),
            ..Default::default()
        },
        ..Options::site("A2A test", SITE)
    })?;
    exchange(g, c).await
}

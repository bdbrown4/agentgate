use super::*;
use agentgate_connect::{gateway::Principal, operations::*};
pub(crate) fn identity(name: &str) -> Option<Principal> {
    (!name.is_empty()).then(|| Principal {
        id: name.into(),
        name: name.into(),
        scopes: if name == "admin" {
            vec!["operations:admin".into()]
        } else {
            vec![]
        },
        anonymous: false,
        tenant: None,
    })
}
pub async fn run(s: &SharedStore, c: &Value) -> StoreResult<Value> {
    let result = execute_journal(OperationJournal::new(s.clone()), c).await;
    if let Err(e) = &result
        && let Some(kind) = e.downcast_ref::<OperationError>()
    {
        return Ok(
            json!({"error":match kind{OperationError::Conflict=>"OperationConflictError",OperationError::Ownership=>"OperationOwnershipError",OperationError::Transition=>"OperationTransitionError",OperationError::Unknown=>"unknown"}}),
        );
    }
    result
}
async fn execute_journal(j: OperationJournal, c: &Value) -> StoreResult<Value> {
    let id = text(c, "id");
    let who = identity(text(c, "caller"));
    let p = who.as_ref();
    let detail = c["detail"].as_str();
    Ok(match text(c, "action") {
        "stable" => {
            json!({"hash":hash_arguments(&c["args"]),"encoded":stable_stringify(&c["args"])})
        }
        "begin" => json!(
            j.begin(BeginOperationInput {
                id: Some(id),
                tool: text(c, "tool"),
                args: &c["args"],
                principal: p.ok_or("missing caller")?,
                upstream_idempotent: c["safe"] == true
            })
            .await?
        ),
        "status" => json!(j.status(id, p).await?),
        "get" => json!(j.get(id, p).await?),
        "retry" => json!(j.retry(id, p, c["force"] == true).await?),
        "cancel" => j.cancel(id, p).await?,
        "start" => j.start(id).await?,
        "fail" => j.fail(id, detail.unwrap_or_default()).await?,
        "markUnknown" => j.mark_unknown(id, detail).await?,
        "succeed" => j.succeed(id, detail).await?,
        "reconcile" => {
            let o = &c["outcome"];
            j.reconcile(
                id,
                text(o, "status"),
                o["resultRef"].as_str(),
                o["note"].as_str(),
            )
            .await?
        }
        "fenceLegacyId" => {
            j.fence_legacy_id(id).await?;
            Value::Null
        }
        "migrate" => j.migrate(text(c, "to"), c["apply"] == true).await?,
        _ => return Err("invalid journal action".into()),
    })
}

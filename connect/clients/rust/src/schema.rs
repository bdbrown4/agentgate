use super::*;
use agentgate_connect::gateway::schema::validate_with_options;
pub async fn run(_: &SharedStore, input: &Value) -> StoreResult<Value> {
    let values = input["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            validate_with_options(&row[0], &row[1], false, row[2].as_bool().unwrap()).is_ok()
        })
        .collect::<Vec<_>>();
    Ok(json!(values))
}

use super::*;

use agentgate_connect::payments::*;
fn probe(c: &Value) -> StoreResult<Value> {
    if let Some(t) = c.get("terms") {
        return Ok(terms_fingerprint(t)?.into());
    }
    if let Some(s) = c.get("scopes") {
        let scopes: Vec<String> = serde_json::from_value(s.clone())?;
        return Ok(json!(actions_from_scopes(&scopes)));
    }
    let mut m = if let Some(f) = c.get("format") {
        Money::parse(text(c, "text"), serde_json::from_value(f.clone())?)?
    } else {
        assert_money(&c["amount"], c["zero"] == true, c["cap"].as_u64())?
    };
    if let Some(v) = c.get("add") {
        m = m.checked_add(&assert_money(v, true, None)?)?;
    }
    Ok(json!({"value":m,"display":m.to_string(),"terms":m.to_terms()}))
}
pub async fn run(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    if let Some(items) = c["values"].as_array() {
        return Ok(Value::Array(
            items
                .iter()
                .map(|item| probe(item).unwrap_or_else(|_| json!({"invalid":true})))
                .collect(),
        ));
    }
    if c["action"] == "validateLimits" {
        let checked = serde_json::from_value(c["limits"].clone())
            .ok()
            .and_then(|limits| SpendBudget::try_new(store.clone(), limits).ok());
        return Ok(json!(if checked.is_some() {
            "valid"
        } else {
            "invalid"
        }));
    }
    let mut b = SpendBudget::new(store.clone(), serde_json::from_value(c["limits"].clone())?);
    b.allow_unconfigured_currencies = c["allowOther"] == true;
    let op = text(c, "action");
    let got = match op {
        "reserve" => b.reserve(&serde_json::from_value(c["hold"].clone())?).await,
        "total" => {
            let code = text(c, "currency");
            let mut v = json!({"total":b.window_total(code).await?});
            if let Some(m) = b.remaining(code).await? {
                v["remaining"] = json!(m);
            }
            Ok(v)
        }
        "release" => b.release(text(c, "id")).await,
        "settle" => b.settle(text(c, "id")).await,
        _ => Err("unknown payment check".into()),
    };
    match got {
        Err(e) if e.is::<BudgetExceededError>() => Ok(json!("limited")),
        Err(_) if matches!(op, "release" | "settle") => Ok(json!("transition")),
        r => r,
    }
}

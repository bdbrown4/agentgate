use super::*;
use agentgate_connect::{efficiency::*, storefront::*};
use axum::http::{HeaderMap, HeaderName, HeaderValue};
use std::collections::BTreeMap;
pub async fn run(_s: &SharedStore, c: &Value) -> StoreResult<Value> {
    Ok(eval(c).unwrap_or_else(|_| json!({"invalid":true})))
}
fn eval(c: &Value) -> StoreResult<Value> {
    match text(c, "action") {
        "product" | "menu" => {
            let business: CatalogBusiness = serde_json::from_value(c["business"].clone())?;
            let result = if c["action"] == "product" {
                catalog_product_json_ld(&business, &serde_json::from_value(c["item"].clone())?)?
            } else {
                let items: Option<Vec<CatalogProduct>> =
                    serde_json::from_value(c["items"].clone())?;
                catalog_menu_json_ld(&business, items.as_deref(), c["menuName"].as_str())?
            };
            let raw = serialize_json_ld(&result);
            Ok(json!({"result":serde_json::from_str::<Value>(&raw)?,"safe":!raw.contains('<')}))
        }
        "form" => {
            let f = &c["form"];
            let names: Vec<String> =
                serde_json::from_value(f["reservedNames"].clone()).unwrap_or_default();
            let form = WebMcpForm::new(
                text(f, "name"),
                text(f, "description"),
                f["enabled"] != false,
                &names,
            );
            let fields = c["fields"]
                .as_array()
                .ok_or("missing fields")?
                .iter()
                .map(|v| form.field(text(v, "name"), text(v, "description"), v["title"].as_str()))
                .collect::<Vec<_>>();
            Ok(json!({"form":form.form,"fields":fields}))
        }
        "signals" => {
            let mut existing = HeaderMap::new();
            if let Some(fields) = c["headers"].as_object() {
                for (k, v) in fields {
                    existing.insert(
                        HeaderName::from_bytes(k.as_bytes())?,
                        HeaderValue::from_str(v.as_str().unwrap_or_default())?,
                    );
                }
            }
            let h =
                content_signal_headers(&serde_json::from_value(c["signals"].clone())?, &existing)?;
            Ok(json!(
                h.iter()
                    .map(|(k, v)| (k.as_str(), v.to_str().unwrap()))
                    .collect::<BTreeMap<_, _>>()
            ))
        }
        "format" => {
            let mut calls = 0;
            let fields = c["fields"]
                .as_array()
                .ok_or("missing fields")?
                .iter()
                .filter_map(|x| x.as_str())
                .collect::<Vec<_>>();
            let value = select_response(c["value"].clone(), c["mode"].as_str(), |rec| {
                calls += 1;
                pick_fields(&rec, &fields)
            })?;
            Ok(json!({"calls":calls,"value":value}))
        }
        _ => Err("unknown markup operation".into()),
    }
}

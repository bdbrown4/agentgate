use super::*;
use crate::operations::stable_stringify;

const LIMIT: usize = 4 << 20;
fn valid(ok: bool) -> UcpResult<()> {
    if ok {
        Ok(())
    } else {
        Err(UcpError::internal())
    }
}
fn label(value: &Value, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|v| !v.trim().is_empty() && v.encode_utf16().count() <= max)
}
fn snapshot(items: &Value) -> UcpResult<()> {
    let mut ids = HashSet::new();
    let mut identify = |v: &Value| {
        let id = str_field(v, "id");
        valid(label(&v["id"], 256) && id.trim() == id && ids.insert(id.to_string()))
    };
    for p in items.as_array().ok_or_else(UcpError::internal)? {
        identify(p)?;
        valid(
            label(&p["title"], 1024)
                && (!member(p, "description") || label(&p["description"], 16384)),
        )?;
        for k in ["url", "image"] {
            valid(!member(p, k) || label(&p[k], 8192) && secure(&p[k], None, None))?
        }
        if member(p, "categories") {
            valid(
                p["categories"]
                    .as_array()
                    .is_some_and(|cats| cats.len() <= 50 && cats.iter().all(|x| label(x, 256))),
            )?
        }
        let vs = rows(&p["variants"]);
        valid(!vs.is_empty() && vs.len() <= 250)?;
        let mut axes = HashSet::new();
        for v in vs {
            identify(v)?;
            let currency = str_field(v, "currency");
            valid(
                label(&v["title"], 1024)
                    && v["available"].is_boolean()
                    && currency.len() == 3
                    && currency.bytes().all(|c| c.is_ascii_uppercase())
                    && v["currency"] == vs[0]["currency"]
                    && v["amount"].as_f64().is_some_and(|n| {
                        (0.0..9007199254740992.0).contains(&n) && n.fract() == 0.0
                    }),
            )?;
            if let Some(opts) = v.get("options") {
                let fields = opts
                    .as_array()
                    .filter(|a| a.len() <= 16)
                    .ok_or_else(UcpError::internal)?;
                let mut names = HashSet::new();
                for item in fields {
                    let name = str_field(item, "name");
                    valid(
                        label(&item["name"], 256)
                            && label(&item["label"], 256)
                            && names.insert(name),
                    )?;
                    axes.insert(name);
                }
                valid(axes.len() <= 16)?;
            }
        }
    }
    Ok(())
}
fn matches(v: &Value, selected: &[Value], skip: Option<&str>) -> bool {
    selected.iter().all(|s| {
        skip == s["name"].as_str()
            || rows(&v["options"])
                .iter()
                .any(|x| x["name"] == s["name"] && x["label"] == s["label"])
    })
}
fn public_labels(choices: &[Value]) -> Value {
    Value::Array(
        choices
            .iter()
            .map(|item| json!({"name":item["name"],"label":item["label"]}))
            .collect(),
    )
}
fn axes(p: &Value, selected: Option<&[Value]>) -> Vec<Value> {
    let variants = rows(&p["variants"]);
    let mut keys = vec![];
    let mut values = HashMap::<&str, Vec<&str>>::new();
    for v in variants {
        for item in rows(&v["options"]) {
            let key = str_field(item, "name");
            let label = str_field(item, "label");
            let entry = values.entry(key).or_insert_with(|| {
                keys.push(key);
                vec![]
            });
            if !entry.contains(&label) {
                entry.push(label)
            }
        }
    }
    keys.into_iter().map(|name|{
  let mut stock=HashMap::new();
  if let Some(fields)=selected{
   for v in variants.iter().filter(|v|matches(v,fields,Some(name))){
    for item in rows(&v["options"]).iter().filter(|s|s["name"]==name){
     *stock.entry(str_field(item,"label")).or_insert(false)|=v["available"]==true;
    }
   }
  }
  let choices=values[name].iter().map(|label|if selected.is_some(){
   json!({"label":label,"exists":stock.contains_key(label),"available":stock.get(label).copied().unwrap_or_default()})
  }else{json!({"label":label})}).collect::<Vec<_>>();
  json!({"name":name,"values":choices})
 }).collect()
}
fn amount(v: &Value) -> u64 {
    v["amount"].as_f64().unwrap_or_default() as u64
}
fn project(
    p: &Value,
    variants: &[&Value],
    selected: Option<&[Value]>,
    ids: Option<&HashSet<&str>>,
) -> UcpResult<(Value, usize)> {
    let all = rows(&p["variants"]);
    let money = |value: u64| json!({"amount":value,"currency":all[0]["currency"]});
    let desc = |v: &Value| json!({"plain":p.get("description").unwrap_or(&v["title"])});
    let mut out = json!({"id":p["id"],"title":p["title"],"description":desc(p),
  "price_range":{"min":money(all.iter().map(amount).min().unwrap()),"max":money(all.iter().map(amount).max().unwrap())},"variants":[]});
    if member(p, "url") {
        out["url"] = p["url"].clone()
    }
    if member(p, "image") {
        out["media"] = json!([{"type":"image","url":p["image"],"alt_text":p["title"]}])
    }
    if !rows(&p["categories"]).is_empty() {
        out["categories"] = Value::Array(
            rows(&p["categories"])
                .iter()
                .map(|x| json!({"value":x}))
                .collect(),
        );
    }
    let options = axes(p, selected);
    if !options.is_empty() {
        out["options"] = Value::Array(options)
    }
    if let Some(fields) = selected {
        out["selected"] = public_labels(fields)
    }
    let mut size = stable_stringify(&out).len();
    valid(size <= LIMIT)?;
    for (i, v) in variants.iter().enumerate() {
        let mut row = json!({"id":v["id"],"title":v["title"],"description":desc(v),"price":money(amount(v)),"availability":{"available":v["available"]}});
        if !rows(&v["options"]).is_empty() {
            row["options"] = public_labels(rows(&v["options"]))
        }
        if let Some(keys) = ids {
            let mut inputs = vec![];
            if i == 0 && keys.contains(str_field(p, "id")) {
                inputs.push(json!({"id":p["id"],"match":"featured"}))
            }
            if keys.contains(str_field(v, "id")) {
                inputs.push(json!({"id":v["id"],"match":"exact"}))
            }
            row["inputs"] = Value::Array(inputs);
        }
        size += stable_stringify(&row).len() + usize::from(i > 0);
        valid(size <= LIMIT)?;
        out["variants"].as_array_mut().unwrap().push(row);
    }
    Ok((out, size))
}
fn detail(p: &Value, vs: Vec<&Value>, b: &Value) -> UcpResult {
    let mut matching = vec![];
    let mut selected;
    if let Some(v) = vs.iter().find(|v| v["id"] == b["id"]) {
        selected = rows(&v["options"]).to_vec();
        matching.push(*v);
        matching.extend(
            vs.iter()
                .copied()
                .filter(|item| item["id"] != b["id"] && matches(item, &selected, None)),
        );
    } else {
        selected = rows(b.get("selected").unwrap_or(&vs[0]["options"])).to_vec();
        let mut order = rows(&b["preferences"]).to_vec();
        for s in &selected {
            if !order.contains(&s["name"]) {
                order.push(s["name"].clone())
            }
        }
        loop {
            matching.extend(vs.iter().copied().filter(|v| matches(v, &selected, None)));
            if !matching.is_empty() {
                break;
            }
            if let Some(k) = order.pop() {
                selected.retain(|item| item["name"] != k)
            } else {
                break;
            }
        }
    }
    Ok(json!({"product":project(p,&matching,Some(&selected),None)?.0}))
}

impl Engine {
    pub(super) async fn catalog(&self, op: &Operation, req: UcpRequest) -> UcpResult {
        let b = &req.body;
        let lookup = op.name == "lookup_catalog";
        if lookup && rows(&b["ids"]).len() > 50 {
            return Err(UcpError::public(
                400,
                "request_too_large",
                "Provide at most 50 identifiers.",
            ));
        }
        if let Err(msg) = schema::validate(&op.schema, b, false) {
            let text = if msg.ends_with(": not allowed") {
                "Unexpected catalog field.".into()
            } else {
                msg.replace(": anyOf", ": must match at least one schema in anyOf")
                    .replace(": pattern mismatch", ": does not match pattern")
            };
            return Err(UcpError::invalid(&text));
        }
        let price = &b["filters"]["price"];
        let low = price["min"].as_f64().unwrap_or_default();
        let high = price["max"].as_f64().unwrap_or(f64::INFINITY);
        if low > high {
            return Err(UcpError::invalid("Minimum price exceeds maximum price."));
        }
        let mut seen = HashSet::new();
        if rows(&b["selected"])
            .iter()
            .any(|v| !seen.insert(str_field(v, "name")))
        {
            return Err(UcpError::invalid("Select each option name at most once."));
        }
        let query = b["query"].as_str().map(|q| q.trim().to_string());
        let products =
            self.catalog.as_ref().ok_or_else(UcpError::internal)?(query, req.cancellation.clone())
                .await?;
        valid(!req.cancellation.is_cancelled())?;
        snapshot(&products)?;
        let requested_currency = b["context"]["currency"]
            .as_str()
            .filter(|_| price.is_object());
        if requested_currency.is_some_and(|currency| {
            !rows(&products).is_empty()
                && !rows(&products)
                    .iter()
                    .any(|p| p["variants"][0]["currency"] == currency)
        }) {
            return Err(UcpError::invalid(
                "Price filters require the catalog currency.",
            ));
        }
        let offset = str_field(&b["pagination"], "cursor")
            .strip_prefix('p')
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or_default();
        let limit = b["pagination"]["limit"].as_f64().unwrap_or(10.0).min(50.0) as usize;
        let ids: HashSet<_> = rows(&b["ids"]).iter().filter_map(Value::as_str).collect();
        let mut count = 0;
        let mut remaining = LIMIT;
        let mut results = vec![];
        for p in rows(&products) {
            let categories = rows(&b["filters"]["categories"]);
            if !categories.is_empty()
                && !categories
                    .iter()
                    .any(|v| rows(&p["categories"]).contains(v))
            {
                continue;
            }
            let vs = rows(&p["variants"]);
            if requested_currency.is_some_and(|c| vs[0]["currency"] != c) {
                continue;
            }
            let mut eligible = vs
                .iter()
                .filter(|v| (low..=high).contains(&(amount(v) as f64)))
                .collect::<Vec<_>>();
            if eligible.is_empty() {
                continue;
            }
            if op.name == "get_product" {
                if p["id"] == b["id"] || eligible.iter().any(|v| v["id"] == b["id"]) {
                    return detail(p, eligible, b);
                }
                continue;
            }
            if lookup {
                eligible = eligible
                    .into_iter()
                    .enumerate()
                    .filter_map(|(i, v)| {
                        (ids.contains(str_field(v, "id"))
                            || i == 0 && ids.contains(str_field(p, "id")))
                        .then_some(v)
                    })
                    .collect();
                if eligible.is_empty() {
                    continue;
                }
            } else {
                count += 1;
                if count <= offset || results.len() >= limit || remaining == 0 {
                    continue;
                }
                eligible.truncate(1)
            }
            let (item, size) = project(p, &eligible, None, lookup.then_some(&ids))?;
            if let Some(rest) = remaining.checked_sub(size + usize::from(!results.is_empty())) {
                remaining = rest;
                results.push(item)
            } else if lookup {
                return Err(UcpError::public(
                    400,
                    "request_too_large",
                    "Request fewer catalog identifiers.",
                ));
            } else {
                remaining = 0
            }
        }
        if op.name == "get_product" {
            return Err(UcpError::public(200, "not_found", "Product not found."));
        }
        if lookup {
            return Ok(json!({"products":results}));
        }
        let end = offset + results.len() as u64;
        let mut page = json!({"total_count":count,"has_next_page":end<count});
        if end < count {
            page["cursor"] = json!(format!("p{end}"))
        }
        Ok(json!({"products":results,"pagination":page}))
    }
}

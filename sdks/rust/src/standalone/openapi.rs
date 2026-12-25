//! A selected HTTP operation cannot choose a new origin, route, method or credentials.
use super::*;
use crate::gateway::openapi::{OpenApiOptions, import_openapi_tools};
use reqwest::header;

async fn send(source: Source, verb: String, body: bool, mut req: Request) -> GatewayResult {
    let base = source.url.as_str().trim_end_matches('/');
    check(
        req.url().as_str().starts_with(&format!("{base}/"))
            && matches(req.url().path(), r"^[a-zA-Z0-9._~/-]+$")
            && req.method().as_str() == verb,
    )?;
    req.headers_mut().clear();
    req.headers_mut().insert(
        header::ACCEPT,
        header::HeaderValue::from_static("application/json"),
    );
    if let Some(data) = req.body() {
        check(
            body && data
                .as_bytes()
                .filter(|b| b.len() <= LIMIT)
                .and_then(decode_object)
                .is_some(),
        )?;
        req.headers_mut().insert(
            header::CONTENT_TYPE,
            header::HeaderValue::from_static("application/json"),
        );
    }
    let mut res = source.send(req).await?;
    let media = res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    check(
        res.status().is_success()
            && (media == "application/json" || media.ends_with("+json"))
            && res.content_length().is_none_or(|len| len <= LIMIT as u64),
    )?;
    let mut bytes = Vec::new();
    let mut decoder = crate::http_body::Reader::new(res.headers(), LIMIT).ok_or_else(invalid)?;
    loop {
        let chunk = res.chunk().await.map_err(|_| invalid())?;
        bytes.extend(decoder.feed(chunk.as_deref()).ok_or_else(invalid)?);
        if chunk.is_none() {
            break;
        }
    }
    let value = decode_object(&bytes).ok_or_else(invalid)?;
    Ok(json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value}))
}

fn select(doc: &Value, name: &str) -> GatewayResult<(Vec<String>, String, bool)> {
    let operation_error = || {
        GatewayError::input(format!(
            "Expected exactly one OpenAPI operation for {name}."
        ))
    };
    let mut found = None;
    for (path, item) in object(&doc["paths"], "")? {
        for (method, op) in object(item, "")? {
            if op.get("operationId").and_then(Value::as_str) == Some(name) {
                check(found.is_none()).map_err(|_| operation_error())?;
                found = Some((path, item, method, op));
            }
        }
    }
    let (path, item, method, op) = found.ok_or_else(operation_error)?;
    check(
        matches!(method.as_str(), "get" | "post") && path.starts_with('/') && !path.ends_with("//"),
    )?;
    let valid = Regex::new(r"^(?:[a-zA-Z0-9_.~-]+|\{[a-zA-Z0-9_]+\})$").unwrap();
    let mut slots = Vec::new();
    for segment in path[1..].strip_suffix('/').unwrap_or(&path[1..]).split('/') {
        check(!matches!(segment, "." | "..") && valid.is_match(segment))?;
        if segment.starts_with('{') {
            slots.push(segment[1..segment.len() - 1].to_owned());
        }
    }
    let mut names = HashSet::new();
    let mut variables = Vec::new();
    for p in array(item, "parameters")?
        .iter()
        .chain(array(op, "parameters")?)
    {
        let key = text(&p["name"], LIMIT, r"^[a-zA-Z0-9][a-zA-Z0-9._-]*$")?;
        check(
            key != "body"
                && p.get("$ref").is_none()
                && matches!(p["in"].as_str(), Some("path" | "query"))
                && names.insert(key),
        )?;
        if p["in"] == "path" {
            variables.push(key.to_owned());
        }
    }
    slots.sort();
    variables.sort();
    check(slots == variables)?;
    let body = op.get("requestBody").is_some();
    check(
        !body || method == "post" && op["requestBody"]["content"]["application/json"].is_object(),
    )?;
    Ok((slots, method.to_ascii_uppercase(), body))
}

fn valid_input(args: &Value, slots: &[String], body: bool) -> bool {
    static SAFE: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$").unwrap());
    slots.iter().all(|s| match &args[s] {
        Value::String(v) => SAFE.is_match(v),
        Value::Number(n) => SAFE.is_match(&n.to_string()),
        _ => false,
    }) && args.get("body").is_none_or(|v| body && v.is_object())
}

pub(super) fn import(
    doc: &Value,
    source: Source,
    selected: &Object,
) -> GatewayResult<Vec<ImportedTool>> {
    text(&doc["openapi"], 128, r"^3\.[01](?:\.[0-9]+)?$")?;
    let mut tools = Vec::new();
    for (name, policy) in selected {
        let (slots, verb, body) = select(doc, name)?;
        let key = name.clone();
        let src = source.clone();
        let mut matches = import_openapi_tools(
            doc,
            OpenApiOptions {
                base_url: Some(source.url.to_string()),
                filter: Some(Arc::new(move |op| op.operation_id.as_ref() == Some(&key))),
                transport: Some(Arc::new(move |req| {
                    Box::pin(send(src.clone(), verb.clone(), body, req))
                })),
                ..Default::default()
            },
        )?;
        check(matches.len() == 1)?;
        let mut tool = matches.pop().ok_or_else(invalid)?;
        let d = &mut tool.descriptor;
        d["name"] = json!(format!("{}__{}", source.name, name));
        d["timeoutMs"] = source.timeout.into();
        d["inputSchema"]["type"] = "object".into();
        d["inputSchema"]["additionalProperties"] = false.into();
        d.as_object_mut()
            .ok_or_else(invalid)?
            .extend(object(policy, "")?.clone());
        let dispatch = tool.handler;
        tool.handler = handler(move |args, call| {
            let valid = valid_input(&args, &slots, body);
            let invoke = dispatch.clone();
            async move {
                if valid && let Ok(result) = invoke(args, call).await {
                    return Ok(result);
                }
                Ok(
                    json!({"isError":true,"content":[{"type":"text","text":"The upstream API could not complete the request."}]}),
                )
            }
        });
        tools.push(tool);
    }
    Ok(tools)
}

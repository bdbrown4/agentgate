//! Application-owned, read-only contract checks. No implicit network or browser client.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use uuid::Uuid;

mod transaction;
pub use transaction::*;

/// POST the body to an isolated gateway at this application-relative path.
pub struct ContractRequest {
    pub path: &'static str,
    pub headers: BTreeMap<&'static str, &'static str>,
    pub body: Value,
}

/// HTTP status and decoded JSON-RPC envelope.
pub struct ContractResponse {
    pub status: u16,
    pub body: Value,
}

/// Only confirmed tool errors belong here. Propagate adapter errors separately.
pub enum ContractOutcome {
    Data(Value),
    ToolError(String),
}

/// Fixed labels only. No application data or underlying errors.
#[derive(Debug, PartialEq, Eq)]
pub struct ContractFailure {
    pub protocol: &'static str,
    pub stage: &'static str,
}

impl std::fmt::Display for ContractFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Read-only contract failed: {}/{}",
            self.protocol, self.stage
        )
    }
}

impl std::error::Error for ContractFailure {}

/// Provide your own test fixtures, network deadlines and browser automation.
#[async_trait]
pub trait ContractHost: Send {
    type Error: Send;

    /// Snapshot the nonempty state object that must stay unchanged.
    async fn observe(&mut self) -> Result<Value, Self::Error>;
    async fn exchange(&mut self, request: ContractRequest)
    -> Result<ContractResponse, Self::Error>;
    async fn web_mcp(&mut self, tool: &str, input: Value) -> Result<ContractOutcome, Self::Error>;

    /// Normalize an outcome to a nonempty JSON object. None rejects the result.
    fn project(&mut self, outcome: ContractOutcome) -> Option<Value> {
        match outcome {
            ContractOutcome::Data(data) => Some(data),
            ContractOutcome::ToolError(_) => None,
        }
    }
}

fn normalize(value: &mut Value) -> Option<()> {
    match value {
        Value::Array(items) => {
            for item in items {
                normalize(item)?;
            }
        }
        Value::Object(obj) => {
            for item in obj.values_mut() {
                normalize(item)?;
            }
        }
        Value::Number(n) => {
            let number = n.as_f64()?;
            if number.fract() == 0.0 {
                if number.abs() > 9_007_199_254_740_991.0 {
                    return None;
                }
                *n = (number as i64).into();
            }
        }
        _ => {}
    }
    Some(())
}

fn record(mut value: Value, nonempty: bool) -> Option<Value> {
    if nonempty && value.as_object()?.is_empty() {
        return None;
    }
    value.as_object()?;
    normalize(&mut value)?;
    Some(value)
}

fn request(tool: &str, input: Value, mcp: bool, id: &str) -> ContractRequest {
    let mut headers = BTreeMap::from([
        ("Content-Type", "application/json"),
        ("Accept", "application/json"),
    ]);
    let (path, method, params) = if mcp {
        headers.insert("Accept", "application/json, text/event-stream");
        ("/mcp", "tools/call", json!({"name":tool,"arguments":input}))
    } else {
        headers.insert("A2A-Version", "1.0");
        (
            "/a2a",
            "SendMessage",
            json!({
                "message":{"messageId":Uuid::new_v4().to_string(),"role":"ROLE_USER","parts":[{"data":input}]},
                "configuration":{"acceptedOutputModes":["application/json"]}
            }),
        )
    };
    ContractRequest {
        path,
        headers,
        body: json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}),
    }
}

fn decode(reply: ContractResponse, id: &str, mcp: bool) -> Option<ContractOutcome> {
    let body = reply.body;
    if reply.status != 200
        || body["jsonrpc"] != "2.0"
        || body["id"] != id
        || body.get("error").is_some()
    {
        return None;
    }
    let result = &body["result"];
    if mcp {
        let content = result["content"].as_array()?;
        if let Some(flag) = result.get("isError")
            && flag.as_bool()?
        {
            let first = content.first()?;
            if first["type"] != "text" || result.get("structuredContent").is_some() {
                return None;
            }
            return Some(ContractOutcome::ToolError(
                first["text"].as_str()?.to_owned(),
            ));
        }
        return Some(ContractOutcome::Data(result["structuredContent"].clone()));
    }
    let message = &result["message"];
    let parts = message["parts"].as_array()?;
    if result.get("task").is_some()
        || message["role"] != "ROLE_AGENT"
        || message["messageId"].as_str()?.trim().is_empty()
        || parts.len() != 1
        || ["raw", "text", "url"]
            .iter()
            .any(|key| parts[0].get(*key).is_some())
    {
        return None;
    }
    Some(ContractOutcome::Data(parts[0]["data"].clone()))
}

/// Dispatch once per entry point in order. Compare before and after even on a
/// failed invocation. Stop at the first failure. This cannot roll back writes.
pub async fn run_read_only_contract(
    host: &mut (impl ContractHost + ?Sized),
    tool: &str,
    input: Value,
    expected: Value,
) -> Result<[&'static str; 3], ContractFailure> {
    let setup = || ContractFailure {
        protocol: "setup",
        stage: "setup",
    };
    if tool.trim().is_empty() {
        return Err(setup());
    }
    let input = record(input, false).ok_or_else(setup)?;
    let expected = record(expected, true).ok_or_else(setup)?;
    let mut baseline = None;
    let routes = ["mcp", "webmcp", "a2a"];
    for protocol in routes {
        let fail = |stage| ContractFailure { protocol, stage };
        let before = host
            .observe()
            .await
            .ok()
            .and_then(|v| record(v, true))
            .ok_or_else(|| fail("before"))?;
        if baseline.get_or_insert_with(|| before.clone()) != &before {
            return Err(fail("state"));
        }
        let id = Uuid::new_v4().to_string();
        let mcp = protocol == "mcp";
        let reply = if protocol == "webmcp" {
            host.web_mcp(tool, input.clone()).await.map(Some)
        } else {
            host.exchange(request(tool, input.clone(), mcp, &id))
                .await
                .map(|r| decode(r, &id, mcp))
        };
        let after = host
            .observe()
            .await
            .ok()
            .and_then(|v| record(v, true))
            .ok_or_else(|| fail("after"))?;
        if before != after {
            return Err(fail("state"));
        }
        let outcome = match reply.map_err(|_| fail("invoke"))? {
            Some(ContractOutcome::Data(v)) => {
                ContractOutcome::Data(record(v, false).ok_or_else(|| fail("response"))?)
            }
            Some(ContractOutcome::ToolError(text)) if !text.trim().is_empty() => {
                ContractOutcome::ToolError(text)
            }
            _ => return Err(fail("response")),
        };
        let actual = host
            .project(outcome)
            .and_then(|v| record(v, true))
            .ok_or_else(|| fail("project"))?;
        if actual != expected {
            return Err(fail("expect"));
        }
    }
    Ok(routes)
}

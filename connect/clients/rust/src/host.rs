use super::*;
use agentgate_connect::gateway::{AgentGateway, ApiKey, HttpRequest, Options};
use axum::http::{HeaderMap, HeaderName, Method};

pub async fn run(_: &SharedStore, c: &Value) -> StoreResult<Value> {
    if c["constants"] == true {
        use agentgate_connect::gateway::*;
        return Ok(
            json!({"paths":std::collections::BTreeMap::from(DOCUMENT_PATHS),
            "mandates":std::collections::BTreeMap::from(agentgate_connect::payments::AP2_VERSIONS),
            "schema":SERVER_CARD_SCHEMA_URL, "media":[MCP_SERVER_CARD_TYPE,A2A_AGENT_CARD_TYPE,AI_CATALOG_TYPE]}),
        );
    }
    let keys = c["keys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| ApiKey {
            key: text(k, "key").into(),
            name: k["name"].as_str().map(Into::into),
            scopes: serde_json::from_value(k["scopes"].clone()).unwrap(),
        })
        .collect();
    let mut g = AgentGateway::new(Options {
        base_path: "/api".into(),
        version: "1.0.0".into(),
        keys,
        required: c["required"] == true,
        server_card_url: c["card"].as_str().map(Into::into),
        ..Options::site("Host", approval::SITE)
    })?;
    let unused = |_, _| async { panic!("discovery should never invoke the handler") };
    g.tool(
        json!({"name":"price","public":true,"inputSchema":{"type":"object"}}),
        unused,
    )?;
    g.tool(
        json!({"name":"reserve","scopes":["read","edit"],"inputSchema":{"type":"object"}}),
        unused,
    )?;
    g.resource(
        json!({"uri":"shop://menu","name":"Menu","scopes":["read"]}),
        unused,
    )?;
    g.prompt(json!({"name":"browse","scopes":["read"]}), unused)?;
    if c["path"].is_string() {
        return approval::exchange(g, c).await;
    }
    let mut headers = HeaderMap::new();
    for (k, v) in c["headers"].as_object().unwrap() {
        headers.insert(
            HeaderName::from_bytes(k.as_bytes())?,
            v.as_str().unwrap().parse()?,
        );
    }
    let req = Arc::new(HttpRequest {
        method: Method::GET,
        uri: "/host".parse()?,
        headers,
        body: Default::default(),
        remote_addr: None,
    });
    let p = match g.require_auth(req).await {
        Ok(p) => p,
        Err(r) => {
            return Ok(
                json!({"status":r.status().as_u16(),"challenge":r.headers()["www-authenticate"].to_str()?}),
            );
        }
    };
    let d = g.decide_tool_call(&p, "reserve").unwrap();
    Ok(
        json!({"id":if p.anonymous{"guest"}else{&p.id},"name":p.name,"scopes":p.scopes,"anonymous":p.anonymous,
        "allow":d.allowed,"reason":d.reason,"requiredScopes":d.required_scopes,
        "visible":g.visible("tools",&p).iter().map(|x|text(x,"name")).collect::<Vec<_>>(),
        "price":g.decide_tool_call(&p,"price").unwrap().allowed,
        "resource":g.can_read(&p,"resources","shop://menu"),"prompt":g.can_read(&p,"prompts","browse"),
        "unknown":g.decide_tool_call(&p,"missing").is_some()||g.can_read(&p,"prompts","missing"),
        "card":g.mcp_server_card_url()}),
    )
}

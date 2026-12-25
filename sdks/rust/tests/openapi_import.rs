//! Run the imported tools against a recording transport and a loopback-only HTTP fixture.
use agentgate_connect::gateway::{openapi::*, *};
use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::{
    io::Write,
    sync::{Arc, Mutex},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

type Records = Arc<Mutex<Vec<reqwest::Request>>>;
fn options(log: Records) -> OpenApiOptions {
    OpenApiOptions {
        public: Some(Arc::new(|_| true)),
        base_url: Some("https://upstream.example".into()),
        include_sensitive_headers: true,
        transport: Some(Arc::new(move |request| {
            log.lock().unwrap().push(request);
            Box::pin(async { Ok(json!({"content":[{"type":"text","text":"done"}]})) })
        })),
        ..Default::default()
    }
}
fn import(doc: &Value, settings: OpenApiOptions) -> (Value, Arc<AgentGateway>) {
    let mut tools = import_openapi_tools(doc, settings).unwrap();
    assert_eq!(tools.len(), 1);
    let tool = tools.pop().unwrap();
    let descriptor = tool.descriptor.clone();
    let mut g =
        AgentGateway::new(Options::site("OpenAPI fixture", "https://shop.example")).unwrap();
    tool.register(&mut g).unwrap();
    (descriptor, Arc::new(g))
}
async fn call(g: &Arc<AgentGateway>, args: Value) -> Value {
    let body = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"lookup","arguments":args}});
    let req = Request::post("https://shop.example/mcp")
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = g.handle(req).await;
    serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap()
}
fn doc(schema: Value) -> Value {
    json!({"openapi":"3.1.1","paths":{"/order":{"post":{"operationId":"lookup","requestBody":{"required":true,"content":{"application/json":{"schema":schema}}}}}}})
}

#[tokio::test]
async fn scalar_json_is_quoted_and_vendor_media_type_is_honored() {
    let log = Records::default();
    let mut api = doc(json!({}));
    api["paths"]["/order"]["post"]["requestBody"]["content"] =
        json!({"application/merge-patch+json":{"schema":true}});
    let (_, g) = import(&api, options(log.clone()));
    let s = r#"{"role":"staff"}"#;
    call(&g, json!({"body":s})).await;
    let rows = log.lock().unwrap();
    let sent = &rows[0];
    assert_eq!(
        sent.headers()["content-type"],
        "application/merge-patch+json"
    );
    assert_eq!(
        serde_json::from_slice::<Value>(sent.body().unwrap().as_bytes().unwrap()).unwrap(),
        s
    );
}

#[tokio::test]
async fn request_schema_hides_read_only_fields_and_runtime_refuses_explicit_values() {
    let log = Records::default();
    let mut api =
        doc(json!({"$ref":"#/components/schemas/Customer%20record","required":["id","name"]}));
    api["components"] = json!({"schemas":{"Customer record":{"type":"object","properties":{
    "id":{"type":"integer","readOnly":true},"name":{"type":"string"},"cart":{"type":"array","items":{
        "type":"object","required":["price"],"properties":{"price":{"readOnly":true},"sku":{"type":"string"}}
    }}}}}});
    let (descriptor, g) = import(&api, options(log.clone()));
    let body = descriptor["inputSchema"]["properties"]["body"].to_string();
    assert!(
        !body.contains("\"id\"") && !body.contains("\"price\""),
        "{body}"
    );
    for value in [
        json!({"name":"ok","id":1}),
        json!({"name":"ok","cart":[{"price":null}]}),
        json!({"cart":[]}),
    ] {
        let response = call(&g, json!({"body":value})).await;
        assert!(
            response["error"].is_object() || response["result"]["isError"] == true,
            "{response}"
        );
    }
    assert!(log.lock().unwrap().is_empty());
    call(
        &g,
        json!({"body":{"name":"ok","other":true,"cart":[{"sku":"bag"}]}}),
    )
    .await;
    assert_eq!(log.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn reference_neighbors_cannot_overwrite_constraints() {
    for revision in ["3.0.3", "3.1.1"] {
        let mut api = doc(json!({"$ref":"#/components/schemas/Value","maximum":10000,"minimum":3}));
        api["openapi"] = revision.into();
        api["components"] = json!({"schemas":{"Value":{"type":"integer","maximum":9}}});
        let log = Records::default();
        let (_, g) = import(&api, options(log.clone()));
        for n in [1, 3, 10] {
            call(&g, json!({"body":n})).await;
        }
        assert_eq!(
            log.lock().unwrap().len(),
            if revision == "3.0.3" { 2 } else { 1 }
        );
    }
}

#[tokio::test]
async fn header_framing_is_reserved_and_integer_parameters_are_exact() {
    let log = Records::default();
    let api = json!({"openapi":"3.1.0","components":{"parameters":{"P":{"name":"id","in":"path","schema":{"$ref":"#/components/schemas/Any"}}},"schemas":{"Any":true,"Never":false}},
        "paths":{"/item/{id}":{"get":{"operationId":"lookup","parameters":[
        {"$ref":"#/components/%70arameters/P"},{"in":"query","name":"q","schema":{"type":"integer"}},
        {"in":"header","name":"X-Ref","schema":{"type":"integer"}},
        {"in":"header","name":"Host"},{"in":"header","name":"CONNECTION"},{"in":"header","name":"Content-Length"},
        {"in":"header","name":"Transfer-Encoding"},{"in":"query","name":"bad","schema":{"$ref":"#/components/schemas/Never"}}]}}}});
    let (descriptor, g) = import(&api, options(log.clone()));
    let properties = &descriptor["inputSchema"]["properties"];
    assert_eq!(properties["id"], true);
    assert_eq!(properties["bad"], false);
    for k in ["Host", "CONNECTION", "Content-Length", "Transfer-Encoding"] {
        assert!(properties.get(k).is_none());
    }
    let n = 123456789012345678_u64;
    call(&g, json!({"id":n,"bad":"no"})).await;
    assert!(log.lock().unwrap().is_empty());
    call(&g,json!({"id":n,"q":n,"X-Ref":n,"Host":"ignored","Transfer-Encoding":"x","Content-Length":"9"})).await;
    let rows = log.lock().unwrap();
    let req = &rows[0];
    assert_eq!(
        req.url().as_str(),
        format!("https://upstream.example/item/{n}?q={n}")
    );
    assert_eq!(req.headers()["x-ref"], n.to_string());
    assert!(
        req.headers().get("host").is_none()
            && req.headers().get("transfer-encoding").is_none()
            && req.headers().get("content-length").is_none()
    );
}

#[test]
fn unsupported_encodings_missing_references_and_swagger_fail_before_registration() {
    let mut docs = vec![
        json!({"swagger":"2.0"}),
        doc(json!({"$ref":"#/missing"})),
        doc(json!({"$ref":"#/wrong%"})),
    ];
    for enc in [
        "multipart/form-data",
        "text/plain",
        "application/x-www-form-urlencoded",
        "application/xml",
        "application/*+json",
    ] {
        let mut api = doc(json!({}));
        api["paths"]["/order"]["post"]["requestBody"]["content"] = json!({(enc):{"schema":{}}});
        docs.push(api);
    }
    for op in [
        json!({"parameters":[{"name":"form","in":"formData"}]}),
        json!({"parameters":[{"$ref":"#/missing"}]}),
        json!({"requestBody":{"$ref":"#/missing"}}),
    ] {
        docs.push(json!({"openapi":"3.1.0","paths":{"/":{"post":op}}}));
    }
    for api in docs {
        assert!(
            import_openapi_tools(&api, options(Records::default())).is_err(),
            "{api}"
        );
    }
}

#[tokio::test]
async fn default_transport_decodes_gzip_and_identifies_the_client() {
    let fixture = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = fixture.local_addr().unwrap();
    let response = tokio::spawn(async move {
        let (mut client, _) = fixture.accept().await.unwrap();
        let mut bytes = vec![];
        while !bytes.windows(4).any(|w| w == b"\r\n\r\n") {
            let mut buf = [0; 512];
            let n = client.read(&mut buf).await.unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&buf[..n]);
        }
        assert!(
            String::from_utf8(bytes)
                .unwrap()
                .to_ascii_lowercase()
                .contains("user-agent: agentgate/")
        );
        let mut gzip = flate2::write::GzEncoder::new(Vec::new(), Default::default());
        gzip.write_all(b"OK").unwrap();
        let bytes = gzip.finish().unwrap();
        client.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",bytes.len()).as_bytes()).await.unwrap();
        client.write_all(&bytes).await.unwrap();
    });
    let api = json!({"openapi":"3.1.0","paths":{"/":{"get":{"operationId":"lookup"}}}});
    let (_, g) = import(
        &api,
        OpenApiOptions {
            base_url: Some(format!("http://{addr}")),
            public: Some(Arc::new(|_| true)),
            ..Default::default()
        },
    );
    let result = call(&g, json!({})).await;
    assert_eq!(result["result"]["content"][0]["text"], "OK", "{result}");
    response.await.unwrap();
}

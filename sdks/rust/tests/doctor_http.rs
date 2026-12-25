//! Local-only HTTP transports exercising the complete discovery and MCP pipeline.
use agentgate_connect::doctor::{Doctor, Report, SiteOptions};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request},
    response::Response,
};
use flate2::{Compression, write::GzEncoder};
use serde_json::{Value, json};
use std::{
    io::Write,
    sync::{Arc, Mutex},
};

#[derive(Clone, Copy, Debug, PartialEq)]
enum Site {
    Declared,
    Catalog,
    Plain,
    Fallback,
    Refused,
}
#[derive(Clone)]
struct Fixture {
    site: Site,
    posted: Arc<Mutex<Vec<String>>>,
}
fn response(status: u16, media: &str, body: impl Into<Body>) -> Response {
    Response::builder()
        .status(status)
        .header("content-type", media)
        .body(body.into())
        .unwrap()
}
fn redirect(location: &str) -> Response {
    Response::builder()
        .status(302)
        .header("location", location)
        .body(Body::empty())
        .unwrap()
}
fn page(site: Site) -> Response {
    let links = match site {
        Site::Declared | Site::Refused => {
            r#"<a href='/docs/mcp'>Guide</a>
            <link rel='llms-txt' href='https://foreign.example/llms.txt'>
            <noscript><a rel='mcp' href='mcp?area=north#setup'>Connect</a></noscript>"#
        }
        Site::Catalog => {
            r#"<link rel='ai-catalog' href='catalog'><a href='/docs/mcp'>Introduction</a>"#
        }
        Site::Plain => r#"<a href='/docs/mcp'>Guide</a><a href='mcp'>Connect</a>"#,
        Site::Fallback => "",
    };
    let mut compressed = GzEncoder::new(Vec::new(), Compression::fast());
    compressed.write_all(b"<html><p>Caf\xe9</p>").unwrap();
    compressed.write_all(links.as_bytes()).unwrap();
    compressed
        .write_all(b"<nav hidden><a href='llms.txt?lang=en#guide'>LLMs</a></nav></html>")
        .unwrap();
    Response::builder()
        .header("content-encoding", "gzip")
        .header("content-type", "text/html; charset=windows-1252")
        .body(Body::from(compressed.finish().unwrap()))
        .unwrap()
}
impl Fixture {
    async fn handle(self, req: Request<Body>) -> Response {
        if req
            .headers()
            .get("user-agent")
            .and_then(|h| h.to_str().ok())
            .is_none_or(|s| s != concat!("agentgate/", env!("CARGO_PKG_VERSION")))
        {
            return response(403, "text/plain", "Missing User-Agent");
        }
        let path = req.uri().path_and_query().unwrap().as_str();
        let endpoint = match self.site {
            Site::Declared | Site::Refused => "/shop/mcp?area=north",
            Site::Catalog => "/catalog/rpc?variant=old",
            Site::Plain | Site::Fallback => "/shop/mcp",
        };
        if req.method() == Method::GET {
            return match path{
                "/start"=>redirect("/shop/?lang=en#redirected"),
                "/shop/?lang=en"=>page(self.site),
                "/shop/llms.txt?lang=en"=>response(200,"text/markdown","Check the MCP connection"),
                "/shop/catalog"=>redirect("/catalog/index.json?rev=2"),
                "/catalog/index.json?rev=2"=>{
                    let mut entries=vec![json!({"type":"text/plain","data":"inline"});65];
                    entries[0]=json!({"type":"application/mcp-server-card+json","url":"cards/server.json?source=shop#details"});
                    response(200,"application/ai-catalog+json",json!({"entries":entries}).to_string())
                }
                "/catalog/cards/server.json?source=shop"=>response(200,"application/mcp-server-card+json",
                    json!({"remotes":[{"type":"streamable-http","url":"../rpc?variant=old#fragment","supportedProtocolVersions":["2025-06-18"]}]}).to_string()),
                p if p==endpoint=>response(405,"text/plain","POST only"),
                _=>response(404,"text/plain","Missing"),
            };
        }
        if path != endpoint {
            return response(404, "text/plain", "Wrong endpoint");
        }
        let input: Value =
            serde_json::from_slice(&to_bytes(req.into_body(), 4096).await.unwrap()).unwrap();
        let method = input["method"].as_str().unwrap();
        self.posted.lock().unwrap().push(method.to_owned());
        let output = match method {
            "server/discover" if self.site == Site::Refused => {
                return response(401, "text/plain", "Credentials required");
            }
            "server/discover" if self.site == Site::Catalog => {
                json!({"supportedVersions":["2025-06-18"]})
            }
            "server/discover" => return response(501, "text/plain", "Unsupported probe"),
            "initialize" => {
                assert_eq!(
                    input["params"]["clientInfo"]["version"],
                    agentgate_connect::VERSION
                );
                json!({"serverInfo":{"name":"Legacy","version":"1"},"capabilities":{"tools":{}},"protocolVersion":"2025-06-18"})
            }
            "notifications/initialized" => return response(202, "text/plain", ""),
            "tools/list" => {
                json!({"tools":[{"name":"lookup","description":"Search","inputSchema":{"type":"object","properties":{"type":{"enum":[]}}}}]})
            }
            _ => return response(400, "text/plain", "Unexpected method"),
        };
        let rpc = json!({"jsonrpc":"2.0","id":input["id"],"result":output});
        if method == "tools/list" {
            response(
                200,
                "text/event-stream",
                format!("event: heartbeat\r\ndata: waiting\r\n\r\nevent: message\ndata: {rpc}\n\n"),
            )
        } else {
            response(200, "application/json", rpc.to_string())
        }
    }
}

async fn run(site: Site) -> (Report, Vec<String>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/start", listener.local_addr().unwrap());
    let posted = Arc::new(Mutex::new(vec![]));
    let state = Fixture {
        site,
        posted: posted.clone(),
    };
    let app = Router::new().fallback(move |r: Request<Body>| state.clone().handle(r));
    let worker = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut options = SiteOptions {
        disable: vec!["a2a".into(), "guides".into()],
        ..Default::default()
    };
    if site != Site::Catalog {
        options.disable.push("aiCatalog".into());
    }
    let report = Doctor::default().check(&base, options).await.unwrap();
    worker.abort();
    let _ = worker.await;
    let requests = posted.lock().unwrap().clone();
    (report, requests)
}

#[tokio::test]
async fn redirects_resolve_relative_links_and_preserve_queries_for_first_party_targets() {
    for site in [Site::Declared, Site::Catalog, Site::Plain, Site::Fallback] {
        let (report, requests) = run(site).await;
        assert!(report.ok, "{site:?} {report}");
        assert_eq!(report.agentgate, agentgate_connect::VERSION);
        assert_eq!(report.tools.listed, ["lookup"], "{site:?} {report}");
        assert!(
            report
                .checks
                .iter()
                .any(|v| v.id == "fetch.llms-txt" && v.status == "pass")
        );
        assert_eq!(report.tool_calls, 0);
        assert_eq!(
            requests,
            [
                "server/discover",
                "initialize",
                "notifications/initialized",
                "tools/list"
            ]
        );
        if site == Site::Catalog {
            assert!(
                report
                    .checks
                    .iter()
                    .any(|v| v.id == "catalog.limit" && v.status == "warn")
            );
            assert!(
                report
                    .checks
                    .iter()
                    .any(|v| v.id == "mcp.connection-card" && v.status == "pass")
            );
        }
    }
}
#[tokio::test]
async fn credential_refusal_stops_before_initialize() {
    let (report, requests) = run(Site::Refused).await;
    assert_eq!(requests, ["server/discover"]);
    assert_eq!(report.assessments["connection"]["outcome"], "unauthorized");
}

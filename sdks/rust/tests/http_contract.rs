use agentgate_connect::gateway::*;
use axum::{
    body::{Body, Bytes, to_bytes},
    http::{HeaderMap, HeaderValue, Method, Request},
    response::{IntoResponse, Response},
};
use std::{io, sync::Arc, time::Duration};

fn options() -> Options {
    Options {
        guides: Guides {
            agents: true,
            agents_markdown: true,
            ..Default::default()
        },
        ..Options::site("Bakery", "https://shop.example")
    }
}
fn get(path: &str) -> Request<Body> {
    Request::get(path).body(Body::empty()).unwrap()
}
fn head(path: &str) -> Request<Body> {
    Request::head(path).body(Body::empty()).unwrap()
}
async fn bytes(r: Response) -> Bytes {
    to_bytes(r.into_body(), 1 << 20).await.unwrap()
}

#[tokio::test]
async fn incomplete_oversized_and_stalled_bodies_report_distinct_statuses() {
    let g = Arc::new(
        AgentGateway::new(Options {
            max_body_bytes: 8,
            body_read_timeout: Some(Duration::from_millis(60)),
            ..options()
        })
        .unwrap(),
    );
    for (body, status) in [
        (
            Body::from_stream(futures_util::stream::once(async {
                Err::<Bytes, _>(io::Error::other("test read error"))
            })),
            400,
        ),
        (Body::from("ab".repeat(20)), 413),
        (
            Body::from_stream(futures_util::stream::pending::<io::Result<Bytes>>()),
            408,
        ),
    ] {
        let r = g
            .handle(
                Request::post("https://shop.example/mcp")
                    .header("content-type", "application/json")
                    .body(body)
                    .unwrap(),
            )
            .await;
        assert_eq!(r.status(), status);
    }
}

#[test]
fn bad_card_or_ambiguous_relative_override_fails_before_rendering() {
    for invalid in [
        "ftp://cards.example/card.json",
        "https://cards.example/x y",
        "//cards.example/path",
    ] {
        assert!(
            AgentGateway::new(Options {
                server_card_url: Some(invalid.into()),
                ..options()
            })
            .is_err()
        );
    }
    let g = AgentGateway::new(Options {
        server_card_url: Some("cards/public.json".into()),
        ..options()
    })
    .unwrap();
    assert_eq!(
        g.mcp_server_card_url(),
        "https://shop.example/cards/public.json"
    );
    for invalid in [
        "javascript:ignored",
        "/local/..//another.example",
        "/%2e%2e//another.example",
    ] {
        let p = Page {
            markdown_url: Some(invalid.into()),
            ..Default::default()
        };
        assert!(g.head_tags(&p).is_err());
        assert!(g.discovery_links(&p).is_err());
        assert!(g.link_header(&p).is_err());
    }
    let mut h = HeaderMap::new();
    let raw = HeaderValue::from_bytes(b"</home>; rel=\"about\"; title=\"Caf\xe9\"").unwrap();
    h.append("link", raw.clone());
    for _ in 0..2 {
        g.discovery_headers(&mut h, &Page::default()).unwrap();
        assert_eq!(h.get_all("link").iter().count(), 2);
        assert_eq!(h.get("link"), Some(&raw));
    }
}
#[test]
fn adapters_forward_all_declared_verbs_and_wildcard_routes() {
    for method in [Method::PUT, Method::PATCH, Method::HEAD] {
        let mut g = AgentGateway::new(options()).unwrap();
        g.route(method, "/inventory/*", false, |_, _, _| async {
            "ok".into_response()
        })
        .unwrap();
        assert!(g.matches_path("/inventory/loaf"));
        assert!(!g.matches_path("/inventories/loaf"));
    }
}

#[tokio::test]
async fn markdown_alternates_accept_repeated_headers_and_head_matches_get() {
    let g = Arc::new(AgentGateway::new(options()).unwrap());
    let mut request = get("/agents");
    request
        .headers_mut()
        .append("accept", HeaderValue::from_static("text/plain"));
    request
        .headers_mut()
        .append("accept", HeaderValue::from_static("text/markdown"));
    let r = g.handle(request).await;
    assert_eq!(r.headers()["content-type"], "text/markdown; charset=utf-8");
    let html = bytes(g.handle(get("/agents")).await).await;
    assert!(
        String::from_utf8_lossy(&html)
            .contains(r#"<meta name="description" content="Agent guide for Bakery.">"#)
    );
    let header = g.handle(head("/agents")).await;
    assert_eq!(header.headers()["content-length"], html.len().to_string());
    assert!(bytes(header).await.is_empty());
    let r = negotiate_markdown(
        &Method::HEAD,
        "text/markdown",
        &HeaderMap::new(),
        || Some("café".into()),
        None,
    )
    .unwrap()
    .unwrap();
    assert_eq!(r.headers()["content-length"], "5");
    assert!(bytes(r).await.is_empty());
}

#[tokio::test]
async fn public_document_uses_trusted_last_hop_and_preserves_head_length() {
    let g = Arc::new(
        AgentGateway::new(Options {
            quota: Some(Arc::new(
                RateLimiter::new(2, Duration::from_secs(900))
                    .unwrap()
                    .trust_proxy(true),
            )),
            ..options()
        })
        .unwrap(),
    );
    let doc = g
        .public_document_handler(PublicDocumentOptions {
            documents: vec!["catalog".into()],
            ..Default::default()
        })
        .unwrap();
    let path = "/.well-known/ai-catalog.json";
    let mut size = 0;
    for (is_head, host, status) in [
        (false, "192.0.2.1", 200),
        (true, "192.0.2.1", 200),
        (false, "192.0.2.1", 429),
        (false, "192.0.2.2", 200),
    ] {
        let mut request = if is_head { head(path) } else { get(path) };
        request
            .headers_mut()
            .insert("x-forwarded-for", host.parse().unwrap());
        let r = doc.handle(&request).await.unwrap();
        assert_eq!(r.status(), status);
        if is_head {
            assert_eq!(r.headers()["content-length"], size.to_string());
            assert!(bytes(r).await.is_empty());
        } else {
            size = bytes(r).await.len()
        }
    }
}

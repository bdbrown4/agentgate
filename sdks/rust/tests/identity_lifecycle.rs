//! Ephemeral keys, loopback JWKS fixtures and a disposable store. No external identities.
mod support;
use agentgate_connect::{
    AgentGateway,
    gateway::{ApiKey, OAuthOptions, OAuthServer, Options, RateLimiter, auth::*},
    state::StateStore,
};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    response::Response,
    routing::get,
};
use base64::prelude::*;
use ed25519_dalek::{Signer, SigningKey};
use futures_util::future::join_all;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use support::Flaky;
use tokio::{net::TcpListener, sync::Notify, time::timeout};
use url::Url;

const CLIENT: &str = "https://app.example/metadata.json";
const CALLBACK: &str = "https://app.example/return";
const RESOURCE: &str = "https://shop.example/mcp";
const AGENT: &str = "https://shop.example/a2a";

fn key() -> SigningKey {
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).unwrap();
    SigningKey::from_bytes(&raw)
}
fn jwks(signer: &SigningKey) -> Value {
    json!({"keys":[{"kty":"OKP","kid":"fixture","alg":"EdDSA","crv":"Ed25519",
        "x":BASE64_URL_SAFE_NO_PAD.encode(signer.verifying_key().as_bytes())}]})
}
fn signed(signer: &SigningKey) -> String {
    let header = BASE64_URL_SAFE_NO_PAD.encode(json!({"alg":"EdDSA","kid":"fixture"}).to_string());
    let claims = BASE64_URL_SAFE_NO_PAD.encode(
        json!({"iss":"issuer","sub":"subject","exp":4_000_000_000_u64,"aud":"shop"}).to_string(),
    );
    let signing = format!("{header}.{claims}");
    let signature = signer.sign(signing.as_bytes());
    format!(
        "{signing}.{}",
        BASE64_URL_SAFE_NO_PAD.encode(signature.to_bytes())
    )
}
fn opts() -> JwtOptions {
    JwtOptions {
        issuer: "issuer".into(),
        claims: ClaimsOptions {
            audience: vec!["shop".into()],
            ..Default::default()
        },
        ..Default::default()
    }
}

#[tokio::test]
async fn only_the_matching_ephemeral_signer_is_accepted() {
    let signer = key();
    let auth = JwtAuthenticator::new(JwtOptions {
        jwks: Some(jwks(&signer)),
        ..opts()
    })
    .unwrap();
    assert!(auth.try_verify(&signed(&signer)).await.unwrap().is_some());
    assert!(auth.try_verify(&signed(&key())).await.unwrap().is_none());
}

#[tokio::test]
async fn jwks_single_flight_outlives_its_first_caller_even_without_caching() {
    let signer = key();
    let token = signed(&signer);
    let started = Arc::new(Notify::new());
    let finish = Arc::new(Notify::new());
    let calls = Arc::new(AtomicUsize::new(0));
    let doc = jwks(&signer);
    let handler = {
        let (started, finish, calls) = (started.clone(), finish.clone(), calls.clone());
        move || {
            let (started, finish, calls, doc) =
                (started.clone(), finish.clone(), calls.clone(), doc.clone());
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                started.notify_one();
                finish.notified().await;
                ([("content-type", "application/json")], doc.to_string())
            }
        }
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let uri = format!("http://{}/keys", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, Router::new().route("/keys", get(handler)))
            .await
            .unwrap();
    });
    let auth = Arc::new(
        JwtAuthenticator::new(JwtOptions {
            jwks_uri: Some(uri),
            cache: Duration::ZERO,
            ..opts()
        })
        .unwrap(),
    );
    let first = {
        let (auth, token) = (auth.clone(), token.clone());
        tokio::spawn(async move { auth.try_verify(&token).await })
    };
    timeout(Duration::from_secs(2), started.notified())
        .await
        .unwrap();
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    let other = join_all((0..10).map(|_| auth.try_verify(&token)));
    tokio::pin!(other);
    // Every waiter polls once before the in-flight response becomes ready.
    assert!(futures_util::poll!(&mut other).is_pending());
    finish.notify_waiters();
    let results = timeout(Duration::from_secs(2), other).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(results.into_iter().all(|r| r.unwrap().is_some()));
    server.abort();
}
fn list(token: &str) -> Request<Body> {
    Request::post("https://shop.example/mcp")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(
            json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}).to_string(),
        ))
        .unwrap()
}
async fn body(r: Response) -> Value {
    serde_json::from_slice(&to_bytes(r.into_body(), 1 << 20).await.unwrap()).unwrap()
}
async fn retryable(reply: Response) {
    assert_eq!(reply.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(reply.headers()["retry-after"], "1");
    assert!(reply.headers().get("www-authenticate").is_none());
    assert_eq!(
        body(reply).await,
        json!({"error":"temporarily_unavailable"})
    );
}
#[tokio::test]
async fn jwks_outage_is_retryable_even_during_cooldown() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let uri = format!("http://{}/keys", listener.local_addr().unwrap());
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let server = tokio::spawn(async move {
        let handler = move || {
            count.fetch_add(1, Ordering::SeqCst);
            async { StatusCode::SERVICE_UNAVAILABLE }
        };
        axum::serve(listener, Router::new().route("/keys", get(handler)))
            .await
            .unwrap();
    });
    let auth = JwtAuthenticator::new(JwtOptions {
        jwks_uri: Some(uri),
        ..opts()
    })
    .unwrap();
    let g = Arc::new(
        AgentGateway::new(Options {
            required: true,
            verify: Some(auth.into_authenticator()),
            quota: Some(Arc::new(RateLimiter::default())),
            ..Options::site("shop", "https://shop.example")
        })
        .unwrap(),
    );
    let token = signed(&key());
    for _ in 0..4 {
        retryable(g.handle(list(&token)).await).await;
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(g.handle(list("invalid")).await.status(), 401);
    server.abort();
}

fn form(values: &[(&str, &str)]) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(values)
        .finish()
}
async fn exchange(g: &Arc<AgentGateway>, params: &[(&str, &str)]) -> Response {
    g.handle(
        Request::post("/oauth/token")
            .header("content-type", "application/x-www-form-urlencoded")
            .body(Body::from(form(params)))
            .unwrap(),
    )
    .await
}
#[tokio::test]
async fn oauth_retries_survive_store_metadata_and_correctable_request_errors() {
    let store = Arc::new(Flaky::default());
    let online = Arc::new(AtomicBool::new(true));
    let metadata = online.clone();
    let oauth = Arc::new(
        OAuthServer::new(
            store.clone(),
            OAuthOptions {
                allow_client_metadata_documents: true,
                fetch_metadata: Some(Arc::new(move |id| {
                    let enabled = metadata.load(Ordering::SeqCst);
                    Box::pin(async move {
                        if !enabled {
                            return Err("fixture outage".into());
                        }
                        Ok(json!({"client_id":id,"redirect_uris":[CALLBACK]}))
                    })
                })),
                ..Default::default()
            },
        )
        .unwrap(),
    );
    let g = Arc::new(
        AgentGateway::new(Options {
            oauth: Some(oauth.clone()),
            required: true,
            audience: vec![RESOURCE.into(), AGENT.into()],
            keys: vec![ApiKey {
                key: "fixture".into(),
                name: None,
                scopes: vec!["catalog".into()],
            }],
            ..Options::site("shop", "https://Shop.Example:443/")
        })
        .unwrap(),
    );
    assert_eq!(oauth.issuer(), "https://Shop.Example:443");
    let verifier = "x".repeat(64);
    let challenge = BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let args = form(&[
        ("response_type", "code"),
        ("client_id", CLIENT),
        ("redirect_uri", CALLBACK),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("resource", RESOURCE),
        ("scope", "catalog"),
    ]);
    let redirect = g
        .handle(
            Request::get(format!("/oauth/authorize?{args}"))
                .header("authorization", "Bearer fixture")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(redirect.status(), 302);
    let location = Url::parse(redirect.headers()["location"].to_str().unwrap()).unwrap();
    let code = location.query_pairs().find(|p| p.0 == "code").unwrap().1;
    let tokens = body(
        exchange(
            &g,
            &[
                ("grant_type", "authorization_code"),
                ("client_id", CLIENT),
                ("code", &code),
                ("code_verifier", &verifier),
                ("redirect_uri", CALLBACK),
            ],
        )
        .await,
    )
    .await;
    let ticket = tokens["refresh_token"].as_str().unwrap();
    let access = tokens["access_token"].as_str().unwrap();
    store.once("get", "oauth:");
    retryable(g.handle(list(access)).await).await;
    store.checked();
    let params = |client, resource| {
        [
            ("grant_type", "refresh_token"),
            ("refresh_token", ticket),
            ("client_id", client),
            ("resource", resource),
        ]
    };
    for (client, resource, why) in [
        ("https://another.example/app", RESOURCE, "invalid_grant"),
        (CLIENT, AGENT, "invalid_target"),
    ] {
        let err = exchange(&g, &params(client, resource)).await;
        assert_eq!(err.status(), 400);
        assert_eq!(body(err).await["error"], why);
    }
    let metadata_key = store
        .list("oauth:")
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.contains(":metadata:") && !s.ends_with(":used"))
        .unwrap();
    store.delete(&metadata_key).await.unwrap();
    online.store(false, Ordering::SeqCst);
    retryable(exchange(&g, &params(CLIENT, RESOURCE)).await).await;
    assert!(oauth.verify(access).await.unwrap().is_some());
    online.store(true, Ordering::SeqCst);
    let rotated = exchange(&g, &params(CLIENT, RESOURCE)).await;
    assert_eq!(rotated.status(), 200);
    assert_ne!(body(rotated).await["refresh_token"], ticket);
}

#[tokio::test]
async fn registration_enforces_name_and_document_limits_before_storage() {
    let store = Arc::new(Flaky::default());
    let oauth = Arc::new(OAuthServer::new(store.clone(), OAuthOptions::default()).unwrap());
    let g = Arc::new(
        AgentGateway::new(Options {
            oauth: Some(oauth),
            ..Options::site("shop", "https://shop.example")
        })
        .unwrap(),
    );
    for (name, pad, status) in [(201, 0, 400), (1, 65_536, 400), (200, 0, 201)] {
        let doc = json!({"redirect_uris":[CALLBACK],"client_name":"a".repeat(name),"padding":"x".repeat(pad)});
        let r = g
            .handle(
                Request::post("/oauth/register")
                    .header("content-type", "application/json")
                    .body(Body::from(doc.to_string()))
                    .unwrap(),
            )
            .await;
        assert_eq!(r.status(), status);
        if status == 400 {
            assert!(store.list("oauth:").await.unwrap().is_empty())
        }
    }
}

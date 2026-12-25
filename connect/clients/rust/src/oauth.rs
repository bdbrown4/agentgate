use super::*;

use crate::approval::{SITE, exchange};
use agentgate_connect::gateway::{AgentGateway, ApiKey, Options, oauth::*};

pub async fn run(s: &SharedStore, c: &Value) -> StoreResult<Value> {
    const SUBJECT: &str = "user & <A> 🥞";
    let ttl = |k: &str| c[k].as_u64().map(Duration::from_millis);
    let defaults = OAuthOptions::default();
    let offline = c["metadataOffline"] == true;
    let mut options = OAuthOptions {
        code_ttl: ttl("codeMs").unwrap_or(defaults.code_ttl),
        access_token_ttl: ttl("accessMs").unwrap_or(defaults.access_token_ttl),
        refresh_token_ttl: ttl("refreshMs").unwrap_or(defaults.refresh_token_ttl),
        refresh_family_ttl: ttl("familyMs"),
        allow_wildcard_scope: c["wildcard"] == true,
        allow_client_metadata_documents: c["cimd"] == true,
        client_metadata_hosts: Some(vec!["app.example".into()]),
        fetch_metadata: Some(Arc::new(move |id| {
            Box::pin(async move {
                if offline {
                    return Err("metadata temporarily unavailable".into());
                }
                Ok(json!({"client_id":id,"redirect_uris":["https://app.example/return"]}))
            })
        })),
        ..defaults
    };
    if let Some(mode) = c["consent"].as_str() {
        let renew = mode == "user";
        let actor = mode.to_string();
        options.on_authorize = Some(Arc::new(move |_| {
            let actor = actor.clone();
            Box::pin(async move {
                Ok(match actor.as_str() {
                    "deny" => Decision::Deny,
                    "login" => Decision::Respond(
                        axum::response::Response::builder()
                            .status(403)
                            .body(axum::body::Body::from("Login requested"))?,
                    ),
                    _ => Decision::Allow {
                        subject: (actor != "once").then(|| SUBJECT.into()),
                        scopes: Some(vec!["quote".into()]),
                    },
                })
            })
        }));
        options.on_refresh = Some(Arc::new(move |grant| {
            Box::pin(async move { Ok(renew && grant.subject == SUBJECT) })
        }));
    }
    let auth = Arc::new(OAuthServer::new(s.clone(), options)?);
    let external = c["external"] == true;
    let audience = if c["resources"].is_array() {
        serde_json::from_value(c["resources"].clone())?
    } else {
        vec![format!("{SITE}/api/mcp"), format!("{SITE}/api/a2a")]
    };
    let keys = [
        ("alice", vec!["quote", "stock"]),
        ("bob", vec!["quote"]),
        ("all", vec!["*"]),
    ]
    .into_iter()
    .filter(|(name, _)| *name != text(c, "removed"))
    .map(|(k, scopes)| ApiKey {
        key: k.into(),
        scopes: scopes.into_iter().map(str::to_owned).collect(),
        name: None,
    })
    .collect();
    let g = AgentGateway::new(Options {
        base_path: "/api".into(),
        required: true,
        keys,
        audience,
        authorization_servers: if external {
            vec!["https://id.example".into()]
        } else {
            vec![]
        },
        oauth: (!external).then_some(auth.clone()),
        ..Options::site("OAuth test", c["site"].as_str().unwrap_or(SITE))
    })?;
    if let Some(token) = c["verify"].as_str() {
        return Ok(auth
            .verify(token)
            .await?
            .map(|p| json!({"id":p.id,"name":p.name,"scopes":p.scopes,"anonymous":p.anonymous}))
            .unwrap_or_default());
    }
    exchange(g, c).await
}

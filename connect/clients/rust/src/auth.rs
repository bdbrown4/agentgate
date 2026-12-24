use super::*;

use agentgate_connect::gateway::{Authenticator, HttpRequest, auth::*};

pub async fn run(_store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let values = |key: &str| -> Vec<String> {
        c[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect()
    };
    let claims = ClaimsOptions {
        audience: values("audience"),
        allow_any_audience: c["allowAnyAudience"] == true,
        name_claim: c["nameClaim"].as_str().map(str::to_owned),
        scopes_claim: c["scopesClaim"].as_str().map(str::to_owned),
    };
    let auth: Authenticator = if let Some(url) = c["endpoint"].as_str() {
        IntrospectionAuthenticator::new(IntrospectionOptions {
            endpoint: url.into(),
            client_id: "app".into(),
            client_secret: "secret".into(),
            claims,
            ..Default::default()
        })?
        .into_authenticator()
    } else {
        let mut options = JwtOptions {
            claims,
            issuer: text(c, "issuer").into(),
            jwks: c.get("jwks").cloned(),
            jwks_uri: c["jwksUri"].as_str().map(str::to_owned),
            timeout: Duration::from_millis(c["jwksTimeoutMs"].as_u64().unwrap_or(5000)),
            max_bytes: c["jwksMaxBytes"].as_u64().unwrap_or(1 << 20) as usize,
            clock_tolerance: Duration::from_secs(c["clockToleranceSeconds"].as_u64().unwrap_or(0)),
            ..Default::default()
        };
        if c["algorithms"].is_array() {
            options.algorithms = values("algorithms")
        }
        JwtAuthenticator::new(options)?.into_authenticator()
    };
    let req = Arc::new(HttpRequest {
        method: Default::default(),
        uri: Default::default(),
        headers: Default::default(),
        body: Default::default(),
        remote_addr: None,
    });
    let mut tasks = JoinSet::new();
    let mut results = vec![];
    for t in values("tokens") {
        let f = auth(t, req.clone());
        let check = async move {
            f.await
                .ok()
                .flatten()
                .map(|p| json!({"id":p.id,"name":p.name,"scopes":p.scopes,"anonymous":p.anonymous}))
        };
        if c["parallel"] == true {
            tasks.spawn(check);
        } else {
            results.push(check.await)
        }
    }
    while let Some(next) = tasks.join_next().await {
        results.push(next?)
    }
    Ok(json!(results))
}

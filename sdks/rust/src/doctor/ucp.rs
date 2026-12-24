//! Offline validation of a fetched UCP profile. No traversal of declared URLs.
use super::transport::Page;
use chrono::NaiveDate;
use regex::Regex;
use serde_json::Value;
use std::{collections::BTreeSet, sync::LazyLock};
use url::Url;

static NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]*[a-z0-9_])?)+$").unwrap()
});

fn nonblank(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.trim().is_empty())
}
fn named(v: &Value) -> bool {
    v.as_str().is_some_and(|s| NAME.is_match(s))
}

pub(crate) fn dated(v: &str) -> bool {
    v.len() == 10
        && v.bytes().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                c == b'-'
            } else {
                c.is_ascii_digit()
            }
        })
        && NaiveDate::parse_from_str(v, "%Y-%m-%d").is_ok()
}
pub(crate) fn secure(v: &Value, namespace: Option<&str>, local: Option<&Url>) -> bool {
    let Some(raw) = v.as_str() else { return false };
    if raw
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
        || raw.match_indices('%').any(|(i, _)| {
            !raw.as_bytes()
                .get(i + 1..i + 3)
                .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
        })
        || !raw
            .split_once("://")
            .and_then(|(_, s)| s.split(['/', '?', '#']).next())
            .is_some_and(|h| !h.is_empty() && !h.contains('@'))
    {
        return false;
    }
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.scheme() != "https" {
        return url.scheme() == "http"
            && matches!(host, "localhost" | "127.0.0.1" | "[::1]")
            && local.is_some_and(|base| base.origin() == url.origin());
    }
    let Some(ns) = namespace else { return true };
    let host = host.trim_end_matches('.');
    if !host.contains('.') || host.bytes().all(|c| c == b'.' || c.is_ascii_digit()) {
        return false;
    }
    let authority = host.split('.').rev().collect::<Vec<_>>().join(".");
    ns == authority
        || ns
            .strip_prefix(&authority)
            .is_some_and(|s| s.starts_with('.'))
}

fn public_keys(v: &Value) -> bool {
    let mut ids = BTreeSet::new();
    v.as_array().is_some_and(|keys| {
        keys.iter().all(|key| {
            let key_type = key["kty"].as_str().unwrap_or_default();
            nonblank(&key["kid"])
                && ids.insert(key["kid"].as_str())
                && !key_type.trim().is_empty()
                && ["d", "p", "q", "dp", "dq", "qi", "oth", "k"]
                    .iter()
                    .all(|s| key.get(s).is_none())
                && (key_type != "EC" || nonblank(&key["y"]))
                && (!matches!(key_type, "EC" | "OKP")
                    || nonblank(&key["x"]) && nonblank(&key["crv"]))
        })
    })
}

pub(super) fn check(p: &Page, advertised: bool, base: &Url) -> (&'static str, String) {
    let fail = |s: &str| ("fail", s.to_string());
    if !advertised
        && (p.status != 200 || matches!(p.media.as_str(), "text/html" | "application/xhtml+xml"))
    {
        return ("skip", "no public UCP profile detected".into());
    }
    if p.status == 0 {
        return fail("advertised profile could not be read within the request limits");
    }
    if p.status != 200 {
        return fail(&format!("HTTP {} at /.well-known/ucp", p.status));
    }
    if p.media != "application/json" {
        return fail("expected application/json");
    }
    let data = p.document();
    if !data.is_object() {
        return fail("invalid JSON");
    }
    let profile = &data["ucp"];
    let Some(version) = profile["version"].as_str().filter(|s| dated(s)) else {
        return fail("expected a dated ucp.version");
    };
    for field in ["keys", "signing_keys"] {
        if data.get(field).is_some_and(|v| !public_keys(v)) {
            return fail(&format!(
                "expected public keys with unique key IDs in {field}"
            ));
        }
    }
    if !matches!(version, "2026-08-25" | "2026-04-08") {
        return ("warn", format!("unverified UCP revision {version}"));
    }
    if profile.get("supported_versions").is_some_and(|v| {
        v.as_object().is_none_or(|older| {
            older.iter().any(|(rev, ref_)| {
                !dated(rev) || rev.as_str() >= version || !secure(ref_, None, None)
            })
        })
    }) {
        return fail("ucp.supported_versions must map older revisions to HTTPS profile URLs");
    }
    let mut bindings = BTreeSet::new();
    let mut count = 0;
    for field in ["services", "capabilities", "payment_handlers"] {
        if field == "capabilities" && profile.get(field).is_none() {
            continue;
        }
        let Some(map) = profile[field].as_object() else {
            return fail(&format!("expected a ucp.{field} object"));
        };
        for (name, decl) in map {
            let Some(list) = decl
                .as_array()
                .filter(|v| !v.is_empty() && NAME.is_match(name))
            else {
                return fail(&format!(
                    "expected reverse-domain names and declaration arrays in ucp.{field}"
                ));
            };
            for item in list {
                if !item["version"].as_str().is_some_and(dated) {
                    return fail(&format!(
                        "invalid declaration or component version in ucp.{field}"
                    ));
                }
                if item.get("config").is_some_and(|v| !v.is_object()) {
                    return fail(&format!("invalid config in ucp.{field}"));
                }
                if item.get("spec").is_some_and(|v| !secure(v, None, None)) {
                    return fail(&format!("expected an HTTPS spec URL in ucp.{field}"));
                }
                if item
                    .get("schema")
                    .is_some_and(|v| !secure(v, Some(name), None))
                {
                    return fail(&format!(
                        "invalid schema URL or namespace authority in ucp.{field}"
                    ));
                }
                match field {
                    "services" => {
                        let Some(t @ ("embedded" | "mcp" | "rest" | "a2a")) =
                            item["transport"].as_str()
                        else {
                            return fail("invalid service transport");
                        };
                        if (t != "embedded" || item.get("endpoint").is_some())
                            && !secure(&item["endpoint"], None, Some(base))
                        {
                            return fail("expected an HTTPS service endpoint");
                        }
                        bindings.insert(t);
                    }
                    "capabilities" => {
                        if version == "2026-08-25" && item.get("schema").is_none() {
                            return fail("missing capability schema URL");
                        }
                        if item.get("extends").is_some_and(|p| match p.as_array() {
                            Some(parents) => parents.is_empty() || !parents.iter().all(named),
                            None => !named(p),
                        }) {
                            return fail("invalid capability extends declaration");
                        }
                        count += 1;
                    }
                    _ => {
                        if !nonblank(&item["id"]) {
                            return fail("missing payment handler ID");
                        }
                    }
                }
            }
        }
    }
    if bindings.is_empty() {
        bindings.insert("none");
    }
    let all = bindings.into_iter().collect::<Vec<_>>().join(", ");
    (
        "pass",
        format!("UCP {version}, capability declarations: {count}, transports: {all}"),
    )
}

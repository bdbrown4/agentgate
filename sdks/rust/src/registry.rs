//! Build the remote-only MCP Registry profile without network access.
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{collections::HashSet, sync::LazyLock};
use url::Url;

pub const SCHEMA_URL: &str =
    "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";
/// The MCP connection card schema used when exporting a registry manifest.
pub const SERVER_CARD_SCHEMA_URL: &str =
    "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
const KEYS: &str = "$schema name title description version websiteUrl icons remotes";
static DNS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$").unwrap());
static PART: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$").unwrap());
static VERSION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,254}$").unwrap());
static SYMBOLIC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^latest$|(?:^|\.)x(?:[.+-]|$)").unwrap());
static WEB: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[a-zA-Z0-9._~!$&'()*+,;=:@%/-]*)?$")
        .unwrap()
});
static LOCAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|\.)(?:localhost|local|internal|home\.arpa|invalid|onion|lan|localtest\.me|lvh\.me|vcap\.me|nip\.io|sslip\.io|xip\.io|traefik\.me)$").unwrap()
});
static SIZE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:[0-9]+x[0-9]+|any)$").unwrap());

fn domain(host: &str) -> bool {
    host.contains('.') && host.split('.').all(|s| DNS.is_match(s))
}
pub fn is_registry_name(name: &str) -> bool {
    name.len() <= 200
        && name
            .split_once('/')
            .is_some_and(|(host, part)| domain(host) && PART.is_match(part))
}

fn fields<'a>(doc: &'a Value, keys: &str, path: &str) -> Result<&'a Map<String, Value>, String> {
    let obj = doc
        .as_object()
        .ok_or_else(|| format!("{path} must be an object"))?;
    if obj
        .keys()
        .any(|k| !keys.split_whitespace().any(|key| key == k))
    {
        return Err(format!("{path} has unsupported fields"));
    }
    Ok(obj)
}
fn valid_label(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 400
        && s.chars().count() <= 100
        && s.trim().trim_matches('\u{feff}') == s
        && !s
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
}
fn public_url(value: &Value, limit: usize, path: &str) -> Result<Url, String> {
    let problem = || {
        format!("{path} must be a fixed public HTTPS URL without credentials, query or fragment")
    };
    let raw = value.as_str().ok_or_else(problem)?;
    if raw.len() > limit || !WEB.is_match(raw) {
        return Err(problem());
    }
    for (at, _) in raw.match_indices('%') {
        let byte = raw
            .get(at + 1..at + 3)
            .and_then(|s| {
                u8::from_str_radix(s, 16)
                    .ok()
                    .filter(|_| !s.starts_with('+'))
            })
            .ok_or_else(problem)?;
        if matches!(byte, b'{' | b'}') {
            return Err(problem());
        }
    }
    let url = Url::parse(raw).map_err(|_| problem())?;
    let host = url.host_str().ok_or_else(problem)?;
    let tld = host.rsplit('.').next().unwrap_or("");
    if url.port() == Some(0)
        || host.len() > 253
        || LOCAL.is_match(host)
        || !domain(host)
        || tld.len() < 2
        || !tld.as_bytes()[..2].iter().all(u8::is_ascii_alphabetic)
    {
        return Err(problem());
    }
    Ok(url)
}

fn icon(value: &Value, i: usize) -> Result<(), String> {
    let path = format!("icons[{i}]");
    let entry = fields(value, "src mimeType theme sizes", &path)?;
    public_url(&value["src"], 255, &format!("{path}.src"))?;
    if entry.get("mimeType").is_some_and(|s| {
        !matches!(
            s.as_str(),
            Some("image/png" | "image/jpeg" | "image/jpg" | "image/svg+xml" | "image/webp")
        )
    }) {
        return Err(format!("{path}.mimeType must be a supported image type"));
    }
    if entry
        .get("theme")
        .is_some_and(|s| s != "light" && s != "dark")
    {
        return Err(format!("{path}.theme must be light or dark"));
    }
    if let Some(sizes) = entry.get("sizes") {
        let list = sizes
            .as_array()
            .ok_or_else(|| format!("{path}.sizes must be an array"))?;
        if !list.iter().all(|v| {
            v.as_str()
                .is_some_and(|s| s.len() <= 4096 && SIZE.is_match(s))
        }) {
            return Err(format!("{path}.sizes must use WxH or any"));
        }
    }
    Ok(())
}

fn parse(value: &Value, card: bool) -> Result<Value, String> {
    let doc = if card {
        fields(
            value,
            &format!("{KEYS} capabilities protocolVersion supportedProtocolVersions transport"),
            "connection card",
        )?
    } else {
        fields(value, KEYS, "server.json")?
    };
    if value["$schema"]
        != if card {
            SERVER_CARD_SCHEMA_URL
        } else {
            SCHEMA_URL
        }
    {
        return Err("unsupported $schema".into());
    }
    if !value["name"].as_str().is_some_and(is_registry_name) {
        return Err("name must identify a server in a reverse-DNS namespace".into());
    }
    if !value["version"]
        .as_str()
        .is_some_and(|s| VERSION.is_match(s) && !SYMBOLIC.is_match(s))
    {
        return Err("version must be a specific release".into());
    }
    let remotes = value["remotes"]
        .as_array()
        .filter(|items| !items.is_empty())
        .ok_or("remotes must contain at least one public endpoint")?;
    let mut out = json!({"$schema":SCHEMA_URL,"name":value["name"],"version":value["version"]});
    for field in ["description", "title"] {
        if field == "title" && !doc.contains_key(field) {
            continue;
        }
        if !value[field].as_str().is_some_and(valid_label) {
            return Err(format!("{field} must be a single line of 1–100 characters"));
        }
        out[field] = value[field].clone()
    }
    let (mut urls, mut hosts, mut endpoints) = (HashSet::new(), HashSet::new(), vec![]);
    for (i, remote) in remotes.iter().enumerate() {
        let path = format!("remotes[{i}]");
        fields(
            remote,
            if card {
                "type url supportedProtocolVersions"
            } else {
                "type url"
            },
            &path,
        )?;
        if remote["type"] != "streamable-http" && remote["type"] != "sse" {
            return Err(format!("{path}.type must be streamable-http or sse"));
        }
        let url = public_url(&remote["url"], 4096, &format!("{path}.url"))?;
        hosts.insert(url.host_str().unwrap_or("").to_owned());
        if !urls.insert(url) {
            return Err(format!("{path} repeats an endpoint"));
        }
        endpoints.push(json!({"type":remote["type"],"url":remote["url"]}));
    }
    if hosts.len() > 32 {
        return Err("remotes exceed the 32-host registry limit".into());
    }
    if let Some(transport) = doc.get("transport") {
        fields(transport, "type url", "transport")?;
        if !endpoints.contains(transport) {
            return Err("transport must match a listed remote".into());
        }
    }
    out["remotes"] = Value::Array(endpoints);
    if let Some(web) = doc.get("websiteUrl") {
        public_url(web, 4096, "websiteUrl")?;
        out["websiteUrl"] = web.clone();
    }
    if let Some(items) = doc.get("icons") {
        for (i, v) in items
            .as_array()
            .ok_or("icons must be an array")?
            .iter()
            .enumerate()
        {
            icon(v, i)?
        }
        out["icons"] = items.clone()
    }
    let raw = out.to_string();
    let size = raw.len() + 5 * raw.matches(['<', '>', '&']).count();
    if size > 128 * 1024 {
        return Err("server.json exceeds the 128 KiB registry limit".into());
    }
    Ok(out)
}

/// Export a fresh manifest from a v1 connection card.
pub fn build_registry_manifest(card: &Value) -> Result<Value, String> {
    parse(card, true)
}
/// Return the first error without including untrusted values.
pub fn validate_registry_manifest(manifest: &Value) -> Result<(), String> {
    parse(manifest, false).map(|_| ())
}

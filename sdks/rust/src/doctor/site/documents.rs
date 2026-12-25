use super::{
    ALIAS, CARD, Document, Http, Page, Report, SiteOptions, UCP, Value, compare, enabled, status,
};
use regex::Regex;
use std::{collections::BTreeMap, sync::LazyLock};
use url::Url;

const MCP: &str = "application/mcp-server-card+json";
const A2A: &str = "application/a2a-agent-card+json";
static DENIAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:40[134]|5\d\d|access denied|forbidden|not found|internal server error)\b")
        .unwrap()
});
static HTML_START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:<!doctype\s+html|<(?:html|head|title|body|form)\b)").unwrap()
});
static COMMENTS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<!--.*?(?:-->|\z)").unwrap());
static MEDIA: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9+!#$&^_.-]+/[a-z0-9+!#$&^_.-]+$").unwrap());
static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^a-z0-9+.-]+").unwrap());

pub(super) fn valid(p: &Page, key: &str) -> bool {
    if p.status != 200 || p.body.trim().is_empty() {
        return false;
    }
    match key {
        "guides.agents" if p.media == "text/html" => {
            let body = Document::parse(p).body;
            !body.trim().is_empty() && !DENIAL.is_match(body.trim())
        }
        "llms-txt" | "guides.agents-md" if p.media == "text/markdown" => {
            let body = COMMENTS.replace_all(&p.body, " ");
            !body.trim().is_empty() && !HTML_START.is_match(body.trim())
        }
        "ai-catalog" => {
            p.media == "application/ai-catalog+json"
                && p.document()["entries"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
        }
        "mcp.tool-card" => p.media == MCP && p.document()["tools"].is_array(),
        "a2a.agent-card" if p.media == A2A => {
            let doc = p.document();
            doc["name"].as_str().is_some_and(|n| !n.trim().is_empty()) && doc["skills"].is_array()
        }
        "mcp.connection-card" if p.media == MCP => {
            let doc = p.document();
            doc["remotes"]
                .as_array()
                .into_iter()
                .flatten()
                .chain(std::iter::once(&doc["transport"]))
                .any(|v| v["url"].as_str().is_some_and(|s| !s.trim().is_empty()))
        }
        _ => false,
    }
}

pub(super) fn record(r: &mut Report, o: &SiteOptions, p: &Page, label: &str, advertised: bool) {
    if !o.front_door || (!advertised && p.status != 200) {
        return;
    }
    let mut id = format!("front-door.document.{label}");
    let prefix = format!("{id}.");
    let count = r
        .checks
        .iter()
        .filter(|f| f.id == id || f.id.starts_with(&prefix))
        .count();
    if count > 0 {
        id.push_str(&format!(".{}", count + 1));
    }
    r.add(&id, status(valid(p, label)), &format!("HTTP {}", p.status));
}

pub(super) async fn entries(
    r: &mut Report,
    h: &Http,
    o: &SiteOptions,
    catalog: &Value,
    path: &str,
) -> (BTreeMap<String, Value>, bool) {
    let mut cards = BTreeMap::new();
    let mut cached = BTreeMap::new();
    let mut advertised = false;
    let Some(base) = h.resolve(path) else {
        return (cards, false);
    };
    for (i, v) in catalog["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        if i >= 64 {
            r.add(
                "catalog.limit",
                "warn",
                "Checked the first 64 catalog entries",
            );
            break;
        }
        let Some(link) = v["url"].as_str().filter(|u| !u.is_empty()) else {
            continue;
        };
        let Some(raw) = v["type"].as_str().filter(|t| !t.is_empty()) else {
            continue;
        };
        let media = raw
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if media.len() > 128 || !MEDIA.is_match(&media) {
            r.add("catalog.entry.invalid", "fail", "");
            continue;
        }
        let key = format!("catalog.entry.{}", ID.replace_all(&media, "-"));
        let Some(address) = super::super::resolve(Some(&base), link) else {
            r.add(&key, "fail", "Invalid catalog URL");
            continue;
        };
        let path = address.path();
        if path == UCP {
            advertised |= address.origin() == h.base.origin();
            continue;
        }
        if !enabled(o, "mcp")
            && (media == MCP
                || path.ends_with("/mcp")
                || path.ends_with(ALIAS)
                || path.ends_with(CARD))
            || !enabled(o, "a2a")
                && (media == A2A
                    || path.ends_with("/agent-card.json")
                    || path.ends_with("/agent.json"))
            || !enabled(o, "llmsTxt") && path.ends_with("/llms.txt")
            || !enabled(o, "guides") && (path.ends_with("/agents") || path.ends_with("/agents.md"))
        {
            continue;
        }
        let p = match cached.entry(address.clone()) {
            std::collections::btree_map::Entry::Vacant(e) => {
                e.insert(h.get(address.as_str(), false).await)
            }
            std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
        };
        r.add(
            &key,
            status(p.status == 200 && p.media == media),
            &format!("HTTP {}", p.status),
        );
        let label = if media == MCP {
            cards.insert(
                link.to_owned(),
                super::connection_card(p.document(), p.url.as_ref()),
            );
            "mcp.connection-card"
        } else if media == A2A && !root_agent(&address, &h.base) {
            "a2a.agent-card"
        } else {
            continue;
        };
        record(r, o, p, label, true);
        compare(r, h, o, address.as_str(), label).await;
    }
    (cards, advertised)
}
fn root_agent(u: &Url, site: &Url) -> bool {
    u.origin() == site.origin() && u.path() == "/.well-known/agent-card.json"
}

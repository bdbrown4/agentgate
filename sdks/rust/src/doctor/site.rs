mod documents;
use super::{
    Fault, Probe, Report, SiteOptions, Value, advisory, contains, inspect,
    markup::{Document, Link, header_links},
    protocol::Tools,
    status,
    transport::{Http, Page},
};
use regex::Regex;
use std::collections::BTreeSet;
use std::sync::LazyLock;
use url::Url;

const CATALOG: &str = "/.well-known/ai-catalog.json";
const ALIAS: &str = "/.well-known/mcp/server-card.json";
const CARD: &str = "/.well-known/mcp-server-card.json";
const UCP: &str = "/.well-known/ucp";

fn discovery(r: &mut Report, label: &str, source: Option<&str>, p: &Page, via: Option<&str>) {
    let src = source.or(via).or_else(|| {
        (1..400)
            .contains(&p.status)
            .then_some("conventional-fallback")
    });
    let id = format!("discovery.{label}");
    let Some(src) = src else {
        r.add(&id, "skip", "");
        return;
    };
    r.add(&id, advisory(src == "body-link"), src);
    let ok = match label {
        "mcp.endpoint" => p.status == 200 || (400..500).contains(&p.status) && p.status != 404,
        "guides.agents" => {
            p.status == 200 && matches!(p.media.as_str(), "text/html" | "application/xhtml+xml")
        }
        _ => p.status == 200,
    };
    r.add(
        &format!("fetch.{label}"),
        status(ok),
        &format!("HTTP {}", p.status),
    );
}

fn guide_matches(p: &Page, tools: &Tools) -> bool {
    static HTML: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<li><code>([^<\s(]+)").unwrap());
    static MD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^[ \t]*-[ \t]+([A-Za-z0-9_.-]+)(?:[ \t]+\([^\n)]*\))?:").unwrap()
    });
    let pattern = if p.media.contains("html") { &HTML } else { &MD };
    pattern
        .captures_iter(&p.body)
        .all(|c| tools.contains_key(&c[1]))
}

fn remote<'a>(
    card: &'a Value,
    http: &Http,
    preferred: Option<&str>,
) -> Option<(&'a str, Option<&'a Value>)> {
    let target = preferred.and_then(|s| http.resolve(s));
    let mut fallback = None;
    let mut local = false;
    let choices = card["remotes"]
        .as_array()
        .filter(|a| !a.is_empty())
        .map_or_else(|| std::slice::from_ref(&card["transport"]), Vec::as_slice);
    for entry in choices {
        if entry.get("type").is_none_or(|t| t == "streamable-http")
            && let Some(url) = entry["url"].as_str().filter(|s| !s.is_empty())
        {
            let Some(address) = http.resolve(url) else {
                continue;
            };
            let candidate = Some((
                url,
                entry
                    .get("supportedProtocolVersions")
                    .or_else(|| card.get("supportedProtocolVersions")),
            ));
            if target.as_ref() == Some(&address) {
                return candidate;
            }
            let on_site = address.origin() == http.base.origin();
            if fallback.is_none() || !local && on_site {
                fallback = candidate;
                local = on_site;
            }
        }
    }
    fallback
}
fn catalog_cards(catalog: &Value) -> impl Iterator<Item = &Value> {
    catalog["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .take(64)
        .filter(|e| {
            e["type"].as_str().is_some_and(|s| {
                s.split(';').next().is_some_and(|v| {
                    v.trim()
                        .eq_ignore_ascii_case("application/mcp-server-card+json")
                })
            })
        })
        .take(8)
}

static COMMENTS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<!--.*?(?:-->|\z)").unwrap());

fn view(text: &str, endpoint: Option<&Url>, mut linked: bool, markdown: bool) -> &'static str {
    static DEFINITION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)^ {0,3}\[[^\[\]\r\n]+\]:[ \t]*([^\r\n]*)").unwrap());
    static LINK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"!?\[([^\[\]\r\n]*)\]\(([^()\r\n]*)\)").unwrap());
    if text.is_empty() {
        return "unavailable";
    }
    let Some(u) = endpoint else { return "none" };
    let path = &u[url::Position::BeforePath..];
    let visible;
    let text = if markdown {
        let mut mark = |raw: &str| {
            if let Some(target) = raw.split_whitespace().next() {
                let target = target.trim_matches(['<', '>']);
                linked |= target == u.as_str() || target == path;
            }
        };
        let without_comments = COMMENTS.replace_all(text, " ");
        let stripped = DEFINITION.replace_all(&without_comments, |m: &regex::Captures| {
            mark(&m[1]);
            " "
        });
        visible = LINK
            .replace_all(&stripped, |m: &regex::Captures| {
                mark(&m[2]);
                format!(" {} ", &m[1])
            })
            .into_owned();
        &visible
    } else {
        text
    };
    let mut relative = false;
    for token in text.split(|ch: char| ch.is_whitespace() || "\"'`*()<>{}[]".contains(ch)) {
        let bare = token.trim_end_matches(['.', ',', ';', '!']);
        if token == u.as_str() || bare == u.as_str() {
            return "url";
        }
        relative |= path.len() > 1 && (token == path || bare == path);
    }
    if relative {
        "path"
    } else if linked {
        "link"
    } else {
        "none"
    }
}

// Normalize only known schema sets. The same key inside literal JSON or
// a property-name map isn't a schema keyword.
pub(super) fn contract_context(parent: &str, key: &str) -> &'static str {
    match (parent, key) {
        ("map", _) => "schema",
        ("dependentRequired", _) => "values",
        (
            "schema",
            "properties" | "patternProperties" | "$defs" | "definitions" | "dependentSchemas",
        ) => "map",
        ("schema", "dependentRequired") => "dependentRequired",
        ("schema", "allOf" | "anyOf" | "oneOf") => "schemas",
        ("schema", "type" | "required" | "enum") => "values",
        (
            "schema",
            "additionalProperties"
            | "unevaluatedProperties"
            | "propertyNames"
            | "items"
            | "prefixItems"
            | "additionalItems"
            | "unevaluatedItems"
            | "contains"
            | "not"
            | "if"
            | "then"
            | "else"
            | "contentSchema",
        ) => "schema",
        _ => "data",
    }
}

fn normalize_contract(value: &mut Value, kind: &str) {
    match value {
        Value::Object(fields) => {
            fields.sort_keys();
            for (key, item) in fields {
                normalize_contract(item, contract_context(kind, key));
            }
        }
        Value::Array(items) => {
            let child = if matches!(kind, "schemas" | "schema") {
                "schema"
            } else {
                "data"
            };
            for item in items.iter_mut() {
                normalize_contract(item, child);
            }
            if matches!(kind, "schemas" | "values") {
                items.sort_by_cached_key(Value::to_string);
            }
        }
        Value::Number(n) if n.is_f64() => {
            if let Some(v) = n
                .as_f64()
                .filter(|v| v.fract() == 0.0 && v.abs() <= 9_007_199_254_740_991.0)
            {
                *value = Value::from(v as i64);
            }
        }
        _ => {}
    }
}

fn matches_card(card: &Value, tools: &Tools) -> bool {
    let mut seen = BTreeSet::new();
    card["tools"].as_array().is_some_and(|entries| {
        entries.len() == tools.len()
            && entries.iter().all(|e| {
                let Some(name) = e["name"].as_str() else {
                    return false;
                };
                seen.insert(name)
                    && tools.get(name).is_some_and(|live| {
                        ["inputSchema", "outputSchema", "annotations"]
                            .iter()
                            .all(|k| match (e.get(k), live.get(k)) {
                                (Some(a), Some(b)) => {
                                    if a == b {
                                        return true;
                                    }
                                    let (mut left, mut right) = (a.clone(), b.clone());
                                    let kind = if *k == "annotations" {
                                        "data"
                                    } else {
                                        "schema"
                                    };
                                    normalize_contract(&mut left, kind);
                                    normalize_contract(&mut right, kind);
                                    left == right
                                }
                                (None, None) => true,
                                _ => false,
                            })
                    })
            })
    })
}

fn enabled(o: &SiteOptions, area: &str) -> bool {
    !o.disable.iter().any(|v| v == area)
}
fn has_remote(v: &Value, endpoint: Option<&Url>) -> bool {
    endpoint.is_some()
        && v["remotes"].as_array().is_some_and(|remotes| {
            remotes.iter().any(|m| {
                m["type"] == "streamable-http"
                    && m["url"]
                        .as_str()
                        .filter(|s| Url::parse(s).is_ok())
                        .and_then(|s| super::resolve(endpoint, s))
                        .as_ref()
                        == endpoint
            })
        })
}

fn registry(r: &mut Report, name: &str, endpoint: Option<&Url>, result: Probe<Value>) {
    let listing = result.unwrap_or_default();
    let server = &listing["server"];
    let meta = &listing["_meta"]["io.modelcontextprotocol.registry/official"];
    let ok = server["name"].as_str() == Some(name)
        && super::nonblank(&server["version"])
        && meta["status"] == "active"
        && meta.get("isLatest").is_none_or(|v| v == true)
        && has_remote(server, endpoint);
    r.add("registry.mcp", status(ok), "");
}

fn connection_card(mut doc: Value, base: Option<&Url>) -> Value {
    fn resolve_entry(entry: &mut Value, base: Option<&Url>) {
        if let Some(target) = entry["url"]
            .as_str()
            .and_then(|link| super::resolve(base, link))
        {
            entry["url"] = target.as_str().into();
        }
    }
    if let Some(transport) = doc.get_mut("transport") {
        resolve_entry(transport, base);
    }
    if let Some(remotes) = doc.get_mut("remotes").and_then(Value::as_array_mut) {
        for remote in remotes {
            resolve_entry(remote, base);
        }
    }
    doc
}

async fn domain(r: &mut Report, h: &Http, alias: &Page, enabled: bool) {
    let fallback = has_remote(
        &connection_card(alias.document(), alias.url.as_ref()),
        h.endpoint.as_ref(),
    );
    let mut matched = false;
    if enabled {
        let catalog = h.get(CATALOG, true).await;
        let root = catalog.document();
        let mut targets = BTreeSet::new();
        if let Some(entries) = root["entries"].as_array() {
            for e in entries.iter().take(64) {
                if e["type"] != "application/mcp-server-card+json" {
                    continue;
                }
                if let Some(card) = e.get("data") {
                    if e.get("url").is_none() {
                        matched |= has_remote(
                            &connection_card(card.clone(), catalog.url.as_ref()),
                            h.endpoint.as_ref(),
                        )
                    }
                } else if let Some(path) = e["url"]
                    .as_str()
                    .and_then(|s| super::resolve(catalog.url.as_ref(), s))
                    && targets.len() < 8
                    && targets.insert(path.clone())
                {
                    let page = h.get(path.as_str(), true).await;
                    matched |= has_remote(
                        &connection_card(page.document(), page.url.as_ref()),
                        h.endpoint.as_ref(),
                    )
                }
            }
        }
    }
    r.add(
        "domain-root.mcp",
        if matched || fallback && !enabled {
            "pass"
        } else if fallback {
            "warn"
        } else {
            "fail"
        },
        "",
    );
    r.add(
        "domain-root.alias",
        if alias.status == 404 {
            "skip"
        } else {
            advisory(fallback)
        },
        "",
    );
}

async fn compare(r: &mut Report, h: &Http, o: &SiteOptions, path: &str, label: &str) {
    let Some(origin) = &o.origin else { return };
    let baseline = h.get(path, true).await;
    let cors = h.page(path, true, false, None, Some(origin)).await;
    let allowed = cors.header("access-control-allow-origin");
    let readable = super::resolve(None, origin).is_some_and(|u| u.origin() == h.base.origin())
        || (cors
            .headers
            .get_all("access-control-allow-origin")
            .iter()
            .count()
            == 1
            && (allowed == "*" || allowed == origin));
    r.add(
        &format!("origin.{label}"),
        status(
            readable
                && documents::valid(&baseline, label)
                && documents::valid(&cors, label)
                && baseline.body == cors.body,
        ),
        "",
    )
}

fn varies_by_accept(p: &Page) -> bool {
    p.headers.get_all("vary").iter().any(|v| {
        v.to_str().is_ok_and(|s| {
            s.split(',')
                .any(|t| t.trim() == "*" || t.trim().eq_ignore_ascii_case("accept"))
        })
    })
}
fn link_parity(h: &Http, home: &Page, head: &Page, d: &Document, o: &SiteOptions) -> bool {
    if home.media != "text/html"
        || head.status != 200
        || head.media != "text/html"
        || !varies_by_accept(home)
        || !varies_by_accept(head)
    {
        return false;
    }
    let active = |rel: &str| match rel {
        "ai-catalog" => enabled(o, "aiCatalog"),
        "llms-txt" => enabled(o, "llmsTxt"),
        "service-doc" => enabled(o, "guides"),
        "mcp" => enabled(o, "mcp"),
        "a2a" => enabled(o, "a2a"),
        _ => false,
    };
    let records = |links: &[Link], source: &str| {
        links
            .iter()
            .filter(|l| {
                l.source == source
                    && (active(&l.rel) || l.rel == "alternate" && l.media == "text/markdown")
            })
            .filter_map(|l| {
                h.resolve(&l.href)
                    .map(|u| (l.rel.clone(), l.media.clone(), u))
            })
            .collect::<BTreeSet<_>>()
    };
    let initial = records(&d.links, "head-metadata");
    if initial
        .iter()
        .filter(|(rel, _, _)| rel == "alternate")
        .count()
        != 1
        || initial != records(&d.links, "http-header")
        || initial != records(&header_links(head), "http-header")
    {
        return false;
    }
    for (rel, path, mime) in [
        ("ai-catalog", CATALOG, "application/ai-catalog+json"),
        ("llms-txt", "/llms.txt", "text/markdown"),
        ("service-doc", "/agents", "text/html"),
        ("service-doc", "/agents.md", "text/markdown"),
        ("mcp", "/mcp", ""),
    ] {
        let key = if rel == "service-doc" { "-" } else { rel };
        if active(rel)
            && let Some(href) = d.find(key, path)
            && !h
                .resolve(href)
                .is_some_and(|url| initial.contains(&(rel.to_owned(), mime.to_owned(), url)))
        {
            return false;
        }
    }
    true
}

async fn front(r: &mut Report, h: &Http, d: &Document, o: &SiteOptions, home: &Page) -> String {
    if o.storefront {
        let alt = d.alternate();
        let linked = h.page(alt, true, false, Some("text/markdown"), None).await;
        let content = if documents::valid(&linked, "guides.agents-md") {
            linked.body.as_str()
        } else {
            ""
        };
        d.storefront(r, content, !alt.is_empty() && content.trim().is_empty());
    }
    if !o.front_door {
        return String::new();
    }
    let md = h
        .page(h.base.as_str(), false, false, Some("text/markdown"), None)
        .await;
    let head = h
        .page(h.base.as_str(), false, true, Some("text/html"), None)
        .await;
    let text = if documents::valid(&md, "guides.agents-md") {
        md.body.as_str()
    } else {
        ""
    };
    r.add(
        "front-door.links",
        status(link_parity(h, home, &head, d, o)),
        "",
    );
    let md_head = h
        .page(h.base.as_str(), false, true, Some("text/markdown"), None)
        .await;
    let valid = !text.is_empty()
        && md_head.status == 200
        && md_head.media == "text/markdown"
        && varies_by_accept(&md)
        && varies_by_accept(&md_head);
    r.add("front-door.markdown", status(valid), "");
    if valid {
        let count = md.header("x-markdown-tokens");
        let other = md_head.header("x-markdown-tokens");
        let counts = |p: &Page| p.headers.get_all("x-markdown-tokens").iter().count();
        let state = match (counts(&md), counts(&md_head)) {
            (0, 0) => "warn",
            (1, 1) => status(
                count == other
                    && !count.starts_with('0')
                    && count.bytes().all(|b| b.is_ascii_digit())
                    && count.parse::<u64>().is_ok_and(|n| n < 1 << 53),
            ),
            _ => "fail",
        };
        r.add("front-door.tokens", state, "");
    }
    text.to_string()
}

pub(super) async fn inspect_site(
    r: &mut Report,
    h: &mut Http,
    o: &SiteOptions,
    expected: &[String],
) -> Probe<()> {
    let home = h
        .page(
            h.base.as_str(),
            false,
            false,
            Some("text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"),
            None,
        )
        .await;
    if home.status == 0
        || ((300..400).contains(&home.status) && !home.header("location").is_empty())
    {
        r.failure("home.reachable", Fault::Transport);
        return Ok(());
    }
    r.add("home.reachable", "pass", "");
    r.add(
        "home.status",
        status(home.status == 200),
        &format!("HTTP {}", home.status),
    );
    r.add(
        "home.content-type",
        advisory(home.media.contains("html")),
        "",
    );
    let doc = Document::parse(&home);
    if doc.limited {
        r.failure("home.markup", Fault::Protocol);
        return Ok(());
    }
    let mut llms = String::new();
    let mut guide = None;
    for (area, path, label) in [
        ("llmsTxt", "/llms.txt", "llms-txt"),
        ("guides", "/agents", "guides.agents"),
        ("guides", "/agents.md", "guides.agents-md"),
        ("a2a", "/.well-known/agent-card.json", "a2a.agent-card"),
    ] {
        if !enabled(o, area) {
            r.add(&format!("discovery.{label}"), "skip", "Surface disabled");
            continue;
        }
        let link = doc.find(if area == "llmsTxt" { "llms-txt" } else { "" }, path);
        let page = h.get(link.unwrap_or(path), false).await;
        let valid = page.status == 200
            && !page.body.trim().is_empty()
            && match area {
                "a2a" => page.document()["skills"].is_array(),
                _ if path == "/agents" => {
                    matches!(page.media.as_str(), "text/html" | "application/xhtml+xml")
                }
                _ => matches!(page.media.as_str(), "text/plain" | "text/markdown"),
            };
        documents::record(r, o, &page, label, link.is_some());
        discovery(r, label, doc.source(link), &page, None);
        if area == "guides" && page.status == 200 {
            guide = Some(page);
        } else if valid && area == "llmsTxt" {
            llms = page.body
        }
        if valid && path != "/agents" {
            compare(r, h, o, link.unwrap_or(path), label).await
        }
    }
    let md = front(r, h, &doc, o, &home).await;
    let catalog_link = doc.find("ai-catalog", CATALOG);
    let mut catalog = Value::Null;
    let mut catalog_url = None;
    if enabled(o, "aiCatalog") {
        let path = catalog_link.unwrap_or(CATALOG);
        let page = h.get(path, false).await;
        discovery(r, "ai-catalog", doc.source(catalog_link), &page, None);
        catalog = page.document();
        catalog_url = page.url.clone();
        documents::record(r, o, &page, "ai-catalog", catalog_link.is_some());
        if page.status == 200 || catalog_link.is_some() {
            compare(r, h, o, path, "ai-catalog").await;
            r.add(
                "catalog.entries",
                status(catalog["entries"].as_array().is_some_and(|a| !a.is_empty())),
                "",
            );
        }
    } else {
        r.add("discovery.ai-catalog", "skip", "Surface disabled");
    }
    let (cards, advertised_profile) = documents::entries(
        r,
        h,
        o,
        &catalog,
        catalog_url.as_ref().map_or(CATALOG, Url::as_str),
    )
    .await;
    if o.front_door
        && enabled(o, "ucp")
        && ["aiCatalog", "llmsTxt", "guides", "mcp", "a2a"]
            .iter()
            .any(|k| enabled(o, k))
    {
        let advertised = advertised_profile || doc.find("ucp", UCP).is_some();
        let profile = h
            .page(UCP, true, false, Some("application/json"), None)
            .await;
        let (state, detail) = super::ucp::check(&profile, advertised, &h.base);
        r.add("front-door.ucp", state, &detail);
    }
    if !enabled(o, "mcp") {
        r.add("discovery.mcp.endpoint", "skip", "Surface disabled");
        r.add("discovery.mcp.tool-card", "skip", "Surface disabled");
        r.add("mcp.handshake", "skip", "");
        r.assess("disabled", &[], "", "", "", false);
        return Ok(());
    }
    let direct = doc.find("mcp", "/mcp");
    let declared = direct.filter(|href| doc.declared_mcp(href));
    let mut card_ref = None;
    let mut card = Value::Null;
    let mut local = false;
    let preferred = declared.and_then(|s| h.resolve(s));
    // A local package can precede the HTTP server in a catalog.
    for item in catalog_cards(&catalog) {
        let candidate = if let Some(path) = item["url"].as_str().filter(|s| !s.is_empty()) {
            card_ref = Some(path);
            cards.get(path).cloned().unwrap_or_default()
        } else {
            connection_card(item["data"].clone(), catalog_url.as_ref())
        };
        let Some(address) = remote(&candidate, h, declared).and_then(|(s, _)| h.resolve(s)) else {
            continue;
        };
        let exact = preferred.as_ref() == Some(&address);
        let on_site = address.origin() == h.base.origin();
        if exact || card.is_null() || !local && on_site {
            card = candidate;
            local = on_site;
        }
        if exact || preferred.is_none() && local {
            break;
        }
    }
    let mut address = remote(&card, h, declared);
    let catalog_remote = address.and_then(|(url, _)| h.resolve(url));
    let alias_page = h.get(ALIAS, true).await;
    let alias = connection_card(alias_page.document(), alias_page.url.as_ref());
    let alias_url = remote(&alias, h, declared);
    if address.is_none() && card_ref.is_none() {
        address = alias_url
    }
    let tool_link = doc.find("", CARD);
    let tool_page = h.get(tool_link.unwrap_or(CARD), false).await;
    discovery(r, "mcp.tool-card", doc.source(tool_link), &tool_page, None);
    documents::record(r, o, &tool_page, "mcp.tool-card", tool_link.is_some());
    let tool_card = connection_card(tool_page.document(), tool_page.url.as_ref());
    let tool_url = remote(&tool_card, h, declared.or(address.map(|p| p.0))).map(|p| p.0);
    // A card or explicit relation identifies a server more precisely than an
    // untyped link ending in "/mcp". Prefer first-party declarations throughout.
    let selected = [declared, address.map(|p| p.0), tool_url, direct]
        .into_iter()
        .flatten()
        .filter_map(|s| h.resolve(s))
        .min_by_key(|u| u.origin() != h.base.origin());
    let fallback = doc
        .sibling_endpoint()
        .filter(|u| u.origin() == h.base.origin());
    let mut endpoint = selected.or(fallback).or_else(|| h.resolve("/mcp"));
    let direct = direct.filter(|link| h.resolve(link) == endpoint);
    let mut signals = vec![];
    for src in ["head-metadata", "http-header"] {
        if doc
            .links
            .iter()
            .any(|l| l.rel == "mcp" && l.source == src && h.resolve(&l.href) == endpoint)
        {
            signals.push(src)
        }
    }
    if catalog_remote.is_some() && catalog_link.is_some() && catalog_remote == endpoint {
        signals.push("ai-catalog")
    } else if catalog_remote.is_none()
        && tool_link.is_some()
        && tool_url.is_some_and(|u| h.resolve(u) == endpoint)
    {
        signals.push("server-card")
    }
    let via = if catalog_remote.is_some() {
        Some("ai-catalog")
    } else if address.is_some() || tool_url.is_some() {
        doc.source(tool_link).or(Some("conventional-fallback"))
    } else {
        None
    };
    let mut missing = false;
    if endpoint
        .as_ref()
        .is_some_and(|p| p.origin() == h.base.origin() || o.allow_cross_origin)
    {
        let mut probe = h.get(endpoint.as_ref().unwrap().as_str(), false).await;
        let absent = |page: &Page| !matches!(page.status, 200..=403 | 405 | 406 | 415 | 422);
        if direct.is_none() && via.is_none() && absent(&probe) && endpoint != h.resolve("/mcp") {
            endpoint = h.resolve("/mcp");
            probe = h.get("/mcp", false).await;
        }
        missing = direct.is_none() && via.is_none() && absent(&probe);
        discovery(r, "mcp.endpoint", doc.source(direct), &probe, via);
    } else {
        r.add("discovery.mcp.endpoint", "skip", "Off-origin endpoint");
    }
    h.endpoint = endpoint.clone();
    if o.domain_root {
        domain(r, h, &alias_page, enabled(o, "aiCatalog")).await
    }
    let outcome = if endpoint.is_none()
        || direct.is_none() && card_ref.is_some() && address.is_none()
    {
        r.add(
            "mcp.handshake",
            "fail",
            "Invalid or unavailable advertised server card or endpoint",
        );
        "handshake-failed"
    } else if missing {
        r.add(
            "mcp.handshake",
            "skip",
            "No MCP endpoint advertised or found",
        );
        if !expected.is_empty() {
            r.add("mcp.expected-tools", "fail", "")
        }
        "no-endpoint"
    } else if !o.allow_cross_origin
        && endpoint
            .as_ref()
            .is_some_and(|u| u.origin() != h.base.origin())
    {
        if address.is_some() || tool_url.is_some() {
            r.add("mcp.connection-card", "warn", "Off-origin endpoint");
        }
        r.add("mcp.handshake", "skip", "Off-origin endpoint");
        if o.registry.is_some() {
            r.add(
                "registry.mcp",
                "fail",
                "Cannot verify an off-origin endpoint",
            );
        }
        if !expected.is_empty() {
            r.add("mcp.expected-tools", "fail", "")
        }
        "off-origin"
    } else {
        let tools = inspect(r, h, expected, false, &[]).await;
        if let Some(c) = &mut h.contract {
            c.tools = tools.clone();
        }
        let listed = r
            .checks
            .iter()
            .any(|c| c.id == "mcp.tools-list" && matches!(c.status, "pass" | "warn"));
        if card_ref.is_some() || address.is_some() {
            let ok = address.is_some_and(|(url, vers)| {
                h.resolve(url) == endpoint
                    && vers.is_none_or(|a| {
                        a.as_array().is_some_and(|list| {
                            list.iter().all(super::nonblank)
                                && (list.is_empty()
                                    || contains(
                                        a,
                                        r.handshake["protocolVersion"].as_str().unwrap_or_default(),
                                    ))
                        })
                    })
            });
            r.add("mcp.connection-card", status(ok), "")
        }
        if listed && let Some(ref guide) = guide {
            r.add(
                "guide.tools-match",
                status(guide_matches(guide, &tools)),
                "",
            );
        }
        if listed && (tool_card.is_object() || tool_link.is_some()) {
            r.add(
                "mcp.tool-card-matches",
                status(
                    matches_card(&tool_card, &tools)
                        && tool_url.is_none_or(|u| h.resolve(u) == endpoint),
                ),
                "",
            )
        }
        if let Some(name) = &o.registry {
            registry(r, name, endpoint.as_ref(), h.registry(name).await);
        }
        if listed {
            "ready"
        } else if r
            .checks
            .iter()
            .any(|c| c.id == "mcp.tools-list" && c.status == "skip")
        {
            "no-tools"
        } else if h.denied == 401 {
            "unauthorized"
        } else if h.denied == 403 {
            "forbidden"
        } else if !r.handshake.is_null() {
            "listing-failed"
        } else {
            "handshake-failed"
        }
    };
    let mut html = view(
        &doc.body,
        endpoint.as_ref(),
        doc.links
            .iter()
            .any(|l| l.source == "body-link" && Some(l.href.as_str()) == direct),
        false,
    );
    if home.status != 200 {
        signals.clear()
    }
    if home.status != 200 || !home.media.contains("html") {
        html = "unavailable"
    }
    let md_view = if o.front_door {
        view(&md, endpoint.as_ref(), false, true)
    } else {
        "skip"
    };
    let llms_view = if enabled(o, "llmsTxt") {
        view(&llms, endpoint.as_ref(), false, true)
    } else {
        "skip"
    };
    r.assess(
        outcome,
        &signals,
        html,
        md_view,
        llms_view,
        !expected.is_empty(),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unreachable_registry_is_a_single_failed_check() {
        let mut report = Report::new("http");
        for error in [Fault::Transport, Fault::Protocol, Fault::Timeout] {
            registry(&mut report, "example.test/local", None, Err(error));
        }
        assert_eq!(report.exit_code(), 1);
        assert!(!report.incomplete);
        assert!(
            report
                .checks
                .iter()
                .all(|v| v.id == "registry.mcp" && v.status == "fail")
        );
    }
}

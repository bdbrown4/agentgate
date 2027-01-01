//! Select a single HTTP endpoint and keep the evidence for later comparisons.

use super::{
    ALIAS, CARD, Document, Http, Page, Report, SiteOptions, Url, Value, connection_card, discovery,
    documents, domain, enabled,
};
use std::collections::BTreeMap;

pub(super) struct Catalog {
    pub linked: bool,
    pub document: Value,
    pub url: Option<Url>,
    pub cards: BTreeMap<String, Value>,
}

pub(super) struct Server {
    pub url: Url,
    pub versions: Option<Value>,
}

fn remote(card: &Value, http: &Http, preferred: Option<&str>) -> Option<Server> {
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
            let candidate = || {
                Some(Server {
                    url: address.clone(),
                    versions: entry
                        .get("supportedProtocolVersions")
                        .or_else(|| card.get("supportedProtocolVersions"))
                        .cloned(),
                })
            };
            if target.as_ref() == Some(&address) {
                return candidate();
            }
            let on_site = address.origin() == http.base.origin();
            if fallback.is_none() || !local && on_site {
                fallback = candidate();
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

impl Catalog {
    // A local package can precede the HTTP server in a catalog. A referenced
    // but unavailable card must not silently fall back to the domain alias.
    fn lookup(&self, h: &Http, declared: Option<&str>) -> (Option<Server>, bool) {
        let preferred = declared.and_then(|s| h.resolve(s));
        let mut referenced = false;
        let mut best = None;
        let mut local = false;
        for item in catalog_cards(&self.document) {
            let candidate = if let Some(path) = item["url"].as_str().filter(|s| !s.is_empty()) {
                referenced = true;
                self.cards
                    .get(path)
                    .and_then(|card| remote(card, h, declared))
            } else {
                let card = connection_card(item["data"].clone(), self.url.as_ref());
                remote(&card, h, declared)
            };
            let Some(server) = candidate else { continue };
            let exact = preferred.as_ref() == Some(&server.url);
            let on_site = server.url.origin() == h.base.origin();
            if exact || best.is_none() || !local && on_site {
                best = Some(server);
                local = on_site;
            }
            if exact || preferred.is_none() && local {
                break;
            }
        }
        (best, referenced)
    }
}

pub(super) enum Availability {
    Invalid,
    Missing,
    OffOrigin,
    ReadyToProbe,
}

pub(super) struct Evidence {
    pub signals: Vec<&'static str>,
    pub linked_from_body: bool,
    pub referenced: bool,
    pub server: Option<Server>,
    pub tool_card: Option<Value>,
    pub tool_url: Option<Url>,
    pub availability: Availability,
}

pub(super) async fn discover(
    r: &mut Report,
    h: &mut Http,
    doc: &Document,
    o: &SiteOptions,
    catalog: &Catalog,
) -> Evidence {
    let direct = doc.find("mcp", "/mcp");
    let declared = direct.filter(|href| doc.declared_mcp(href));
    let (mut server, referenced) = catalog.lookup(h, declared);
    let from_catalog = server.is_some();
    let alias = h.get(ALIAS, true).await;
    if server.is_none() && !referenced {
        let card = connection_card(alias.document(), alias.url.as_ref());
        server = remote(&card, h, declared);
    }

    let tool_link = doc.find("", CARD);
    let page = h.get(tool_link.unwrap_or(CARD), false).await;
    discovery(r, "mcp.tool-card", doc.source(tool_link), &page, None);
    documents::record(r, o, &page, "mcp.tool-card", tool_link.is_some());
    let tool_card = connection_card(page.document(), page.url.as_ref());
    let advertised = server.as_ref().map(|s| &s.url);
    let preferred = declared.or_else(|| advertised.map(Url::as_str));
    let tool_url = remote(&tool_card, h, preferred).map(|s| s.url);

    // Within one origin, a declared relation and cards outrank a bare path.
    let selected = [
        declared.and_then(|s| h.resolve(s)),
        advertised.cloned(),
        tool_url.clone(),
        direct.and_then(|s| h.resolve(s)),
    ]
    .into_iter()
    .flatten()
    .min_by_key(|u| u.origin() != h.base.origin());
    let mut endpoint = selected
        .or_else(|| {
            doc.sibling_endpoint()
                .filter(|u| u.origin() == h.base.origin())
        })
        .or_else(|| h.resolve("/mcp"));
    let direct = direct.filter(|link| h.resolve(link) == endpoint);
    let mut signals = vec![];
    for source in ["head-metadata", "http-header"] {
        if doc.links.iter().any(|link| {
            link.rel == "mcp" && link.source == source && h.resolve(&link.href) == endpoint
        }) {
            signals.push(source);
        }
    }
    if from_catalog && catalog.linked && advertised == endpoint.as_ref() {
        signals.push("ai-catalog");
    } else if !from_catalog && tool_link.is_some() && tool_url.is_some() && tool_url == endpoint {
        signals.push("server-card");
    }
    let via = if from_catalog {
        Some("ai-catalog")
    } else if server.is_some() || tool_url.is_some() {
        doc.source(tool_link).or(Some("conventional-fallback"))
    } else {
        None
    };
    let missing = probe(r, h, &mut endpoint, o, doc.source(direct), via).await;
    let availability = if endpoint.is_none() || direct.is_none() && referenced && server.is_none() {
        Availability::Invalid
    } else if missing {
        Availability::Missing
    } else if !o.allow_cross_origin
        && endpoint
            .as_ref()
            .is_some_and(|u| u.origin() != h.base.origin())
    {
        Availability::OffOrigin
    } else {
        Availability::ReadyToProbe
    };
    h.endpoint = endpoint;
    if o.domain_root {
        domain(r, h, &alias, enabled(o, "aiCatalog")).await;
    }
    Evidence {
        signals,
        referenced,
        server,
        tool_url,
        availability,
        linked_from_body: doc
            .links
            .iter()
            .any(|link| link.source == "body-link" && Some(link.href.as_str()) == direct),
        tool_card: (tool_card.is_object() || tool_link.is_some()).then_some(tool_card),
    }
}

async fn probe(
    r: &mut Report,
    h: &Http,
    endpoint: &mut Option<Url>,
    o: &SiteOptions,
    direct: Option<&str>,
    via: Option<&str>,
) -> bool {
    let Some(url) = endpoint
        .as_ref()
        .filter(|u| u.origin() == h.base.origin() || o.allow_cross_origin)
    else {
        r.add("discovery.mcp.endpoint", "skip", "Off-origin endpoint");
        return false;
    };
    let mut probe = h.get(url.as_str(), false).await;
    // Method and content negotiation failures still identify a listening server.
    let absent = |page: &Page| !matches!(page.status, 200..=403 | 405 | 406 | 415 | 422);
    let unadvertised = direct.is_none() && via.is_none();
    if unadvertised && absent(&probe) && *endpoint != h.resolve("/mcp") {
        *endpoint = h.resolve("/mcp");
        probe = h.get("/mcp", false).await;
    }
    if unadvertised && probe.status == 405 {
        let allows = !probe.headers.contains_key("allow")
            || probe
                .headers
                .get_all("allow")
                .iter()
                .filter_map(|value| value.to_str().ok())
                .flat_map(|value| value.split(','))
                .any(|method| method.trim().eq_ignore_ascii_case("POST"));
        let accepts_post = probe.url == *endpoint && allows;
        discovery(
            r,
            "mcp.endpoint",
            None,
            &probe,
            accepts_post.then_some("conventional-fallback"),
        );
        return !accepts_post;
    }
    discovery(r, "mcp.endpoint", direct, &probe, via);
    unadvertised && absent(&probe)
}

use super::{Report, Value, advisory, cases::decode, transport::Page};
use regex::Regex;
use scraper::{ElementRef, Html, Selector};
use std::{collections::BTreeSet, sync::LazyLock};

pub(super) struct Link {
    pub rel: String,
    pub href: String,
    pub source: &'static str,
    pub media: String,
}

#[derive(Default)]
pub(super) struct Document {
    pub links: Vec<Link>,
    pub body: String,
    names: Vec<String>,
    products: usize,
    priced: usize,
    invalid: bool,
    forms: usize,
    complete: usize,
    automatic: bool,
}

fn split_link(value: &str, separator: char) -> Vec<&str> {
    let mut parts = Vec::new();
    let (mut start, mut close, mut escaped) = (0, None, false);
    for (pos, ch) in value.char_indices() {
        if escaped {
            escaped = false;
        } else if close == Some('"') && ch == '\\' {
            escaped = true;
        } else if let Some(stop) = close {
            if ch == stop {
                close = None;
            }
        } else if ch == '"' || ch == '<' {
            close = Some(if ch == '<' { '>' } else { '"' });
        } else if ch == separator {
            parts.push(value[start..pos].trim());
            start = pos + ch.len_utf8();
        }
    }
    if close.is_none() {
        parts.push(value[start..].trim());
    }
    parts
}

fn link_media(value: &str) -> String {
    value
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

pub(super) fn header_links(p: &Page) -> Vec<Link> {
    let mut links = Vec::new();
    for header in p
        .headers
        .get_all("link")
        .iter()
        .filter_map(|h| h.to_str().ok())
    {
        for field in split_link(header, ',') {
            let mut parts = split_link(field, ';').into_iter();
            let Some(href) = parts
                .next()
                .and_then(|v| v.strip_prefix('<')?.strip_suffix('>'))
                .filter(|v| !v.is_empty())
            else {
                continue;
            };
            let (mut rel, mut media) = (None, None);
            for part in parts {
                if let Some((name, raw)) = part.split_once('=') {
                    let value = raw.trim().trim_matches('"');
                    if name.trim().eq_ignore_ascii_case("rel") {
                        rel.get_or_insert(value);
                    }
                    if name.trim().eq_ignore_ascii_case("type") {
                        media.get_or_insert(value);
                    }
                }
            }
            for relation in rel.unwrap_or_default().split_whitespace() {
                links.push(Link {
                    rel: relation.to_ascii_lowercase(),
                    href: href.to_owned(),
                    source: "http-header",
                    media: link_media(media.unwrap_or_default()),
                });
            }
        }
    }
    links
}

fn term(v: &Value) -> &str {
    let t = v.as_str().unwrap_or_default();
    t.strip_prefix("https://schema.org/")
        .or_else(|| t.strip_prefix("http://schema.org/"))
        .unwrap_or(t)
}
fn typed(t: &Value, n: &str) -> bool {
    term(t) == n || t.as_array().is_some_and(|a| a.iter().any(|k| term(k) == n))
}
fn priced(v: &Value) -> bool {
    static PRICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]+(\.[0-9]+)?$").unwrap());
    if let Some(a) = v.as_array() {
        return !a.is_empty() && a.iter().all(priced);
    }
    let price = v["price"].as_f64().or_else(|| {
        v["price"]
            .as_str()
            .filter(|s| PRICE.is_match(s))?
            .parse::<f64>()
            .ok()
    });
    price.is_some_and(|n| n.is_finite() && n >= 0.0)
        && v["priceCurrency"]
            .as_str()
            .is_some_and(|c| c.len() == 3 && c.bytes().all(|b| b.is_ascii_uppercase()))
        && typed(&v["@type"], "Offer")
        && matches!(
            term(&v["availability"]),
            "InStock"
                | "OutOfStock"
                | "BackOrder"
                | "Discontinued"
                | "InStoreOnly"
                | "LimitedAvailability"
                | "OnlineOnly"
                | "PreOrder"
                | "PreSale"
                | "SoldOut"
                | "Reserved"
        )
}

impl Document {
    fn collect(&mut self, v: &Value) {
        if let Some(o) = v.as_object() {
            let t = &v["@type"];
            if typed(t, "Product") || typed(t, "MenuItem") {
                self.products += 1;
                if let Some(name) = v["name"].as_str().filter(|n| !n.trim().is_empty()) {
                    self.names.push(name.to_lowercase())
                }
                if priced(&v["offers"]) {
                    self.priced += 1
                }
            }
            for child in o.values() {
                self.collect(child)
            }
        }
        if let Some(a) = v.as_array() {
            for child in a {
                self.collect(child)
            }
        }
    }

    pub fn parse(p: &Page) -> Self {
        static HIDDEN: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i)(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b").unwrap()
        });
        let mut forms = BTreeSet::new();
        let mut d = Self {
            links: header_links(p),
            ..Default::default()
        };
        let dom = Html::parse_document(&p.body);
        let controls = Selector::parse("input,select,textarea,button").unwrap();
        for node in dom.tree.root().descendants() {
            if node.ancestors().enumerate().any(|(depth, parent)| {
                depth >= 64
                    || parent.value().as_element().is_some_and(|e| {
                        matches!(
                            e.name(),
                            "script" | "style" | "template" | "noscript" | "title"
                        ) || e.attr("hidden").is_some()
                            || e.attr("inert").is_some()
                            || e.attr("aria-hidden")
                                .is_some_and(|s| s.eq_ignore_ascii_case("true"))
                            || e.attr("style").is_some_and(|s| HIDDEN.is_match(s))
                    })
            }) {
                continue;
            }
            if let Some(t) = node.value().as_text() {
                d.body.push_str(t);
                d.body.push(' ')
            }
            let Some(el) = ElementRef::wrap(node) else {
                continue;
            };
            let tag = el.value().name();
            if tag == "script"
                && el
                    .attr("type")
                    .is_some_and(|s| s.eq_ignore_ascii_case("application/ld+json"))
            {
                if let Ok(ld) = decode(el.text().collect::<String>().as_bytes()) {
                    d.collect(&ld)
                } else {
                    d.invalid = true
                }
            }
            if matches!(tag, "a" | "link")
                && let Some(href) = el.attr("href").filter(|s| !s.is_empty())
            {
                let source = if tag == "a" {
                    "body-link"
                } else {
                    "head-metadata"
                };
                let relations = el.attr("rel").unwrap_or_default().to_lowercase();
                let mut rels: Vec<_> = relations.split_whitespace().collect();
                if rels.is_empty() {
                    rels.push("")
                }
                for rel in rels {
                    d.links.push(Link {
                        rel: rel.into(),
                        href: href.into(),
                        source,
                        media: link_media(el.attr("type").unwrap_or_default()),
                    });
                }
            }
            if tag == "form"
                && (el.attr("toolname").is_some() || el.attr("tooldescription").is_some())
            {
                d.forms += 1;
                d.automatic |= el.attr("toolautosubmit").is_some();
                let mut valid = ["toolname", "tooldescription"]
                    .iter()
                    .all(|k| el.attr(k).is_some_and(|s| !s.is_empty()));
                valid &= forms.insert(el.attr("toolname").unwrap_or_default().to_owned());
                let mut submit = false;
                let mut fields = false;
                for child in el.select(&controls) {
                    if child.attr("disabled").is_some() {
                        continue;
                    }
                    let kind = child.attr("type").unwrap_or_default();
                    if (child.value().name() == "button" && (kind.is_empty() || kind == "submit"))
                        || (child.value().name() == "input" && kind == "submit")
                    {
                        submit = true
                    } else if child.value().name() != "button"
                        && !matches!(kind, "hidden" | "image" | "button" | "reset")
                    {
                        fields = true;
                        valid &= child.attr("name").is_some_and(|s| !s.trim().is_empty());
                        valid &= child
                            .attr("toolparamdescription")
                            .is_some_and(|s| !s.is_empty())
                    }
                }
                if valid && fields && submit {
                    d.complete += 1
                }
            }
        }
        d
    }

    pub fn find(&self, rel: &str, ending: &str) -> Option<&str> {
        for source in ["body-link", "head-metadata", "http-header"] {
            for l in &self.links {
                if l.source != source {
                    continue;
                }
                let path = l
                    .href
                    .split(['?', '#'])
                    .next()
                    .unwrap_or_default()
                    .trim_end_matches('/');
                if !rel.is_empty() && l.rel == rel
                    || !ending.is_empty() && path.ends_with(ending)
                    || ending == "/.well-known/agent-card.json"
                        && path.ends_with("/.well-known/agent.json")
                {
                    return Some(&l.href);
                }
            }
        }
        None
    }

    pub fn source(&self, target: Option<&str>) -> Option<&'static str> {
        let href = target?;
        ["body-link", "head-metadata", "http-header"]
            .into_iter()
            .find(|s| self.links.iter().any(|l| l.href == href && l.source == *s))
    }
    pub fn alternate(&self) -> &str {
        ["head-metadata", "http-header", "body-link"]
            .iter()
            .find_map(|s| {
                self.links
                    .iter()
                    .find(|l| l.source == *s && l.rel == "alternate" && l.media == "text/markdown")
            })
            .map_or("", |l| l.href.as_str())
    }
    pub fn storefront(&self, r: &mut Report, md: &str, broken: bool) {
        let body = self.body.to_lowercase();
        r.add(
            "storefront.catalog",
            if self.invalid {
                "fail"
            } else {
                advisory(self.products > 0 && self.products == self.names.len())
            },
            "",
        );
        r.add(
            "storefront.offers",
            if self.products == 0 {
                "skip"
            } else {
                advisory(self.priced == self.products)
            },
            "",
        );
        for (id, text) in [
            ("storefront.text", &body),
            ("storefront.markdown", &md.to_lowercase()),
        ] {
            r.add(
                id,
                if id == "storefront.markdown" && broken {
                    "fail"
                } else if self.names.is_empty() {
                    "skip"
                } else {
                    let mut seen = BTreeSet::new();
                    advisory(
                        self.names
                            .iter()
                            .filter(|n| seen.insert(*n))
                            .take(25)
                            .all(|n| text.contains(n)),
                    )
                },
                "",
            );
        }
        static CHECKOUT: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"\b(?:before (?:you )?check ?out|check ?out (?:requires?|requirements|prerequisites)|to check out|before (?:you )?(?:place|placing) (?:an |your )?order)\b.{0,240}\b(?:cart|account|sign in|log in|stock|e-?mail|address|payment|pickup|delivery|shipping|confirm|review|minimum)\b").unwrap()
        });
        let visible = body.split_whitespace().collect::<Vec<_>>().join(" ");
        r.add(
            "storefront.checkout",
            advisory(CHECKOUT.is_match(&visible)),
            "",
        );
        r.add(
            "storefront.webmcp",
            advisory(self.forms > 0 && self.forms == self.complete && !self.automatic),
            "",
        );
    }
}

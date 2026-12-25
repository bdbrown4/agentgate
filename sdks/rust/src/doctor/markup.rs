use super::{Report, Value, advisory, cases::decode, transport::Page};
use regex::Regex;
mod tokens;
use std::{collections::BTreeSet, sync::LazyLock};
use url::Url;

pub(super) struct Link {
    pub rel: String,
    pub href: String,
    pub source: &'static str,
    pub media: String,
}

#[derive(Default)]
pub(super) struct Document {
    base: Option<Url>,
    pub limited: bool,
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

fn absolute(base: Option<&Url>, value: &str) -> Option<String> {
    super::resolve(base, value.trim()).map(Into::into)
}

fn words(value: &str) -> String {
    let mut text = String::from(" ");
    for c in value.chars().flat_map(char::to_lowercase) {
        if c.is_alphanumeric() || c == '_' {
            text.push(c);
            continue;
        }
        if !text.ends_with(' ') {
            text.push(' ');
        }
        if !c.is_whitespace() {
            text.push(c);
            text.push(' ');
        }
    }
    if !text.ends_with(' ') {
        text.push(' ');
    }
    text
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
                .and_then(|v| absolute(p.url.as_ref(), v))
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
        tokens::parse(p)
    }

    fn foreign(&self, url: &Url) -> bool {
        self.base
            .as_ref()
            .is_some_and(|u| url.origin() != u.origin())
    }
    pub fn declared_mcp(&self, href: &str) -> bool {
        self.links.iter().any(|l| l.rel == "mcp" && l.href == href)
    }
    pub fn sibling_endpoint(&self) -> Option<Url> {
        self.base.as_ref()?.join("mcp").ok()
    }
    pub fn find(&self, rel: &str, ending: &str) -> Option<&str> {
        let sibling = self.sibling_endpoint();
        self.links
            .iter()
            .filter_map(|link| {
                let url = Url::parse(&link.href).ok()?;
                let path = url.path().trim_end_matches('/');
                let named = !rel.is_empty() && link.rel == rel;
                let suitable = named
                    || !ending.is_empty() && path.ends_with(ending)
                    || ending == "/.well-known/agent-card.json"
                        && path.ends_with("/.well-known/agent.json");
                if !suitable {
                    return None;
                }
                let conventional =
                    path == "/mcp" || sibling.as_ref().is_some_and(|u| path == u.path());
                // Prefer the site's own resources. Explicit RPC links outrank
                // anchors ending in /mcp, which may simply point to documentation.
                let priority = (
                    self.foreign(&url),
                    rel == "mcp" && !named,
                    rel == "mcp" && !named && !conventional,
                    match link.source {
                        "body-link" => 0,
                        "head-metadata" => 1,
                        _ => 2,
                    },
                );
                Some((priority, link.href.as_str()))
            })
            .min_by_key(|(rank, _)| *rank)
            .map(|(_, href)| href)
    }

    pub fn source(&self, target: Option<&str>) -> Option<&'static str> {
        let href = target?;
        ["body-link", "head-metadata", "http-header"]
            .into_iter()
            .find(|s| self.links.iter().any(|l| l.href == href && l.source == *s))
    }
    pub fn alternate(&self) -> &str {
        self.links
            .iter()
            .filter(|l| l.rel == "alternate" && l.media == "text/markdown")
            .min_by_key(|l| {
                (
                    Url::parse(&l.href).is_ok_and(|url| self.foreign(&url)),
                    match l.source {
                        "head-metadata" => 0,
                        "http-header" => 1,
                        _ => 2,
                    },
                )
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
                    let tokens = words(text);
                    advisory(
                        self.names
                            .iter()
                            .filter(|n| seen.insert(*n))
                            .take(25)
                            .all(|n| tokens.contains(&words(n))),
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

#[cfg(test)]
mod tests {
    use super::*;

    fn inspect(body: &str) -> Document {
        Document::parse(&Page {
            body: body.to_owned(),
            url: Some(Url::parse("https://shop.example/store/").unwrap()),
            ..Default::default()
        })
    }

    #[test]
    fn typed_and_local_links_beat_docs_and_foreign_links() {
        let d = inspect(
            r#"
        <a href="https://other.example/mcp">Third-party</a>
        <a href="/docs/mcp/">Introduction</a>
        <a href="/mcp">Local</a>
        <link href="remote?region=west#connect" rel="mcp">
        <a href="https://other.example/agents">Other guide</a>
        <a href="agents">Local guide</a>
        "#,
        );
        assert_eq!(
            d.find("mcp", "/mcp"),
            Some("https://shop.example/store/remote?region=west")
        );
        assert_eq!(
            d.find("", "/agents"),
            Some("https://shop.example/store/agents")
        );
        assert_eq!(
            inspect("<a href='/docs/mcp'></a><a href='mcp'></a>").find("mcp", "/mcp"),
            Some("https://shop.example/store/mcp")
        );
        assert_eq!(
            inspect("<a href='https://external.example/mcp'></a>").find("mcp", "/mcp"),
            Some("https://external.example/mcp")
        );
        assert_eq!(
            inspect("<a href='/api/mcp'></a>").find("mcp", "/mcp"),
            Some("https://shop.example/api/mcp")
        );
    }

    #[test]
    fn hidden_links_still_count_but_script_style_and_template_are_inert() {
        let d = inspect(
            r#"
            <script>let x="<a href='/script/mcp'>";</script>
            <template><a href='/template/mcp'>Discard</a></template>
            <style>body { content:"<a href='/style/mcp'>" }</style>
            <title>Ignore</title>
            <noscript><a href='mcp#connect'>Hidden one</a></noscript>
            <nav style="display:none"><a href='agents'>Hidden two</a></nav>
            <script type="application/ld+json; charset=UTF-8">
              {"@type":"Product","name":"Sea Salt & Pepper"}
            </script>
            <form toolname="add" tooldescription="Add a product">
              <input name="quantity" toolparamdescription="Quantity"><button>Add</button>
            </form>
            <p>Sea <b>Salt</b>
            &amp; Pepper</p>
        "#,
        );
        assert_eq!(d.links.len(), 2);
        assert_eq!(
            d.find("mcp", "/mcp"),
            Some("https://shop.example/store/mcp")
        );
        assert_eq!(
            d.find("", "/agents"),
            Some("https://shop.example/store/agents")
        );
        assert!(
            !d.body.contains("Ignore") && !d.body.contains("Hidden") && !d.body.contains("Discard")
        );
        assert_eq!(d.products, 1);
        assert_eq!(d.complete, 1);
        let mut r = Report::new("http");
        d.storefront(&mut r, "Sea Salt&Pepper", false);
        for id in [
            "storefront.catalog",
            "storefront.text",
            "storefront.markdown",
            "storefront.webmcp",
        ] {
            assert!(
                r.checks.iter().any(|v| v.id == id && v.status == "pass"),
                "{id}"
            );
        }
        let d = inspect(
            r#"<script type="application/ld+json">{"@type":"Product","name":"Salt"}</script>Salted"#,
        );
        let mut r = Report::new("http");
        d.storefront(&mut r, "Basalt", false);
        for id in ["storefront.text", "storefront.markdown"] {
            assert!(r.checks.iter().any(|v| v.id == id && v.status == "warn"));
        }
    }

    #[test]
    fn streaming_markup_keeps_late_links_without_a_rendering_tree() {
        let document = inspect(&format!(
            "{}{}<a href='mcp'>Endpoint</a>",
            "<div>".repeat(20_000),
            "<b><p>".repeat(3_000)
        ));
        assert!(!document.limited);
        assert_eq!(document.links.len(), 1);
        assert_eq!(
            document.find("mcp", "/mcp"),
            Some("https://shop.example/store/mcp")
        );
        assert!(document.body.contains("Endpoint"));
    }
}

//! Host-side discovery and content negotiation. Empty page overrides request page-specific
//! discovery while a completely unspecified page retains the original head-tag defaults.
use super::*;
use discovery::{CATALOG, CATALOG_TYPE, esc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Page {
    pub absolute: bool,
    pub markdown_url: Option<String>,
    pub documentation_url: Option<String>,
    pub links: Option<HashMap<String, String>>,
}
#[derive(Debug, Clone, Default, Serialize)]
pub struct DiscoveryLink {
    #[serde(rename = "url")]
    pub href: String,
    pub rel: String,
    #[serde(skip_serializing_if = "String::is_empty", rename = "type")]
    pub mime: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub title: String,
}
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NoticeOptions {
    pub heading: Option<String>,
    pub class_name: Option<String>,
    pub site_name: Option<String>,
}

/// Escape text and quoted attribute values.
pub fn escape_html(s: &str) -> String {
    esc(s)
}

pub(super) fn split(raw: &str, sep: u8, angles: bool) -> Vec<&str> {
    let (mut quoted, mut angle, mut skip, mut start) = (false, false, false, 0);
    let mut parts = vec![];
    for (i, ch) in raw.bytes().enumerate() {
        if skip {
            skip = false;
            continue;
        }
        match ch {
            b'\\' if quoted => skip = true,
            b'"' if !angle => quoted = !quoted,
            b'<' | b'>' if angles && !quoted => angle = ch == b'<',
            _ if ch == sep && !angle && !quoted => {
                parts.push(&raw[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    parts.push(&raw[start..]);
    parts
}

fn unquote(s: &str) -> Option<String> {
    if let Some(tail) = s.strip_prefix('"') {
        let mut chars = tail.strip_suffix('"')?.chars();
        let mut value = String::new();
        while let Some(ch) = chars.next() {
            value.push(if ch == '\\' { chars.next()? } else { ch });
        }
        Some(value)
    } else {
        (!s.chars().any(char::is_whitespace)).then(|| s.to_string())
    }
}

pub fn parse_link_header(raw: &str) -> Vec<DiscoveryLink> {
    split(raw, b',', true)
        .into_iter()
        .filter_map(|part| {
            let (href, fields) = part.trim().strip_prefix('<')?.split_once('>')?;
            let mut entry = DiscoveryLink {
                href: href.into(),
                ..Default::default()
            };
            for field in split(fields, b';', true) {
                let Some((k, v)) = field.split_once('=') else {
                    continue;
                };
                let Some(v) = unquote(v.trim()) else { continue };
                match k.trim().to_ascii_lowercase().as_str() {
                    "rel" if entry.rel.is_empty() => entry.rel = v,
                    "type" if entry.mime.is_empty() => entry.mime = v,
                    "title" if entry.title.is_empty() => entry.title = v,
                    _ => {}
                }
            }
            (!entry.rel.is_empty()).then_some(entry)
        })
        .collect()
}

/// Preserve the host's original parameters and append each (relation, URL) pair at most once.
pub fn merge_link_header(raw: &str, entries: &[DiscoveryLink]) -> String {
    let mut parts: Vec<_> = split(raw, b',', true)
        .into_iter()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    let key = |l: &DiscoveryLink| (l.rel.to_ascii_lowercase(), l.href.clone());
    let mut seen: HashSet<_> = parse_link_header(raw).iter().map(key).collect();
    let escape = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    for item in entries {
        if !seen.insert(key(item)) {
            continue;
        }
        let mut part = format!("<{}>; rel=\"{}\"", item.href, escape(&item.rel));
        for (k, v) in [("type", &item.mime), ("title", &item.title)] {
            if !v.is_empty() {
                part.push_str(&format!("; {k}=\"{}\"", escape(v)))
            }
        }
        if !part.contains(['\r', '\n']) {
            parts.push(part)
        }
    }
    parts.join(", ")
}

pub(super) fn values(h: &HeaderMap, key: &str) -> String {
    h.get_all(key)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect::<Vec<_>>()
        .join(", ")
}
pub fn merge_vary(fields: &[&str]) -> String {
    let mut seen = HashSet::new();
    let names = fields
        .iter()
        .flat_map(|s| s.split(','))
        .map(str::trim)
        .filter(|s| !s.is_empty() && seen.insert(s.to_ascii_lowercase()))
        .collect::<Vec<_>>()
        .join(", ");
    if seen.contains("*") {
        "*".into()
    } else {
        names
    }
}

impl AgentGateway {
    fn page_url(&self, href: &str, absolute: bool) -> GatewayResult<String> {
        let path = href.starts_with('/') && !href.starts_with("//");
        let low = href.to_ascii_lowercase();
        if href.chars().any(char::is_control)
            || !path && !low.starts_with("https://") && !low.starts_with("http://")
        {
            return Err(GatewayError::internal("Invalid discovery URL"));
        }
        let public = self
            .public_url(href)
            .ok_or_else(|| GatewayError::internal("Invalid discovery URL"))?;
        if path && !absolute {
            let url =
                Url::parse(&public).map_err(|_| GatewayError::internal("Invalid discovery URL"))?;
            let local = &url[url::Position::BeforePath..];
            if local.starts_with("//") {
                return Err(GatewayError::internal("Invalid discovery URL"));
            }
            Ok(local.to_string())
        } else {
            Ok(public)
        }
    }
    /// Overrides are public paths. Do not prepend the gateway mount a second time.
    pub fn discovery_targets(&self, page: &Page) -> GatewayResult<HashMap<String, String>> {
        let mut targets = HashMap::new();
        for (enabled, key, path) in [
            (self.enabled("llmsTxt"), "llmsTxt", "/llms.txt"),
            (self.enabled("aiCatalog"), "aiCatalog", CATALOG),
            (self.opts.guides.agents, "agents", "/agents"),
            (
                self.opts.guides.agents_markdown,
                "agentsMarkdown",
                "/agents.md",
            ),
            (self.enabled("mcp"), "mcp", "/mcp"),
            (self.enabled("a2a"), "a2a", "/a2a"),
        ] {
            if !enabled {
                continue;
            }
            let url = if let Some(href) = page.links.as_ref().and_then(|m| m.get(key)) {
                self.page_url(href, page.absolute)?
            } else if page.absolute {
                self.absolute(path)
            } else {
                self.path(path)
            };
            targets.insert(key.into(), url);
        }
        Ok(targets)
    }
    fn page_links(&self, page: &Page, head: bool) -> GatewayResult<Vec<DiscoveryLink>> {
        let targets = self.discovery_targets(page)?;
        let specific =
            page.links.is_some() || page.markdown_url.is_some() || page.documentation_url.is_some();
        let legacy = head && !specific;
        let guide = if specific { "service-doc" } else { "alternate" };
        let mut links = vec![];
        let mut add = |key: &str, rel: &str, mime: &str, title: &str| {
            if let Some(href) = targets.get(key) {
                links.push(DiscoveryLink {
                    href: href.clone(),
                    rel: rel.into(),
                    mime: mime.into(),
                    title: title.into(),
                });
            }
        };
        if legacy {
            add("aiCatalog", "ai-catalog", CATALOG_TYPE, "")
        } else {
            add("llmsTxt", "llms-txt", "text/markdown", "")
        }
        add("agents", guide, "text/html", "Agent guide");
        add(
            "agentsMarkdown",
            guide,
            "text/markdown",
            "Agent guide (Markdown)",
        );
        if legacy {
            add("llmsTxt", "llms-txt", "text/markdown", "")
        } else {
            add("aiCatalog", "ai-catalog", CATALOG_TYPE, "");
            add("mcp", "mcp", "", "");
            add("a2a", "a2a", "", "");
        }
        for (url, rel, mime) in [
            (&page.documentation_url, "service-doc", "text/html"),
            (&page.markdown_url, "alternate", "text/markdown"),
        ] {
            if let Some(url) = url {
                links.push(DiscoveryLink {
                    href: self.page_url(url, page.absolute)?,
                    rel: rel.into(),
                    mime: mime.into(),
                    title: String::new(),
                });
            }
        }
        Ok(links)
    }
    pub fn discovery_links(&self, page: &Page) -> GatewayResult<Vec<DiscoveryLink>> {
        self.page_links(page, false)
    }
    pub fn head_tags(&self, page: &Page) -> GatewayResult<String> {
        Ok(self
            .page_links(page, true)?
            .into_iter()
            .map(|l| {
                let mut tag = format!("<link rel=\"{}\"", l.rel);
                if !l.mime.is_empty() {
                    tag.push_str(&format!(" type=\"{}\"", l.mime))
                }
                if !l.title.is_empty() {
                    tag.push_str(&format!(" title=\"{}\"", esc(&l.title)))
                }
                format!("{tag} href=\"{}\">", esc(&l.href))
            })
            .collect::<Vec<_>>()
            .join("\n"))
    }
    pub fn link_header(&self, page: &Page) -> GatewayResult<String> {
        Ok(merge_link_header("", &self.discovery_links(page)?))
    }
    pub fn discovery_headers(&self, h: &mut HeaderMap, page: &Page) -> GatewayResult<()> {
        let entries = self.page_links(page, false)?;
        if h.get_all("link")
            .iter()
            .any(|value| value.to_str().is_err())
        {
            // Preserve host-supplied obs-text bytes exactly. Decode only a
            // temporary copy to deduplicate links added by this middleware.
            let existing = h
                .get_all("link")
                .iter()
                .map(|v| String::from_utf8_lossy(v.as_bytes()))
                .collect::<Vec<_>>()
                .join(", ");
            let seen = parse_link_header(&existing);
            let fresh = entries
                .iter()
                .filter(|entry| {
                    !seen
                        .iter()
                        .any(|s| s.rel.eq_ignore_ascii_case(&entry.rel) && s.href == entry.href)
                })
                .cloned()
                .collect::<Vec<_>>();
            if !fresh.is_empty() {
                let extra = merge_link_header("", &fresh);
                h.append(
                    "link",
                    HeaderValue::from_str(&extra)
                        .map_err(|_| GatewayError::internal("Invalid Link header"))?,
                );
            }
        } else {
            let existing = values(h, "link");
            if !entries.is_empty() || !existing.is_empty() {
                set(h, "link", &merge_link_header(&existing, &entries))
            }
        }
        let token = if entries
            .iter()
            .any(|e| e.rel == "alternate" && e.mime == "text/markdown")
        {
            "Accept"
        } else {
            ""
        };
        discovery::vary(h, token);
        Ok(())
    }
    pub fn catalog_link_tag(&self) -> String {
        format!(
            "<link rel=\"ai-catalog\" href=\"{}\">",
            esc(&self.path(CATALOG))
        )
    }
    pub fn agent_notice(&self, page: &Page, n: &NoticeOptions) -> GatewayResult<String> {
        let targets = self.discovery_targets(page)?;
        let mut lines = vec![format!(
            "<aside class=\"{}\">",
            esc(n.class_name.as_deref().unwrap_or("agentgate-notice"))
        )];
        let heading = n.heading.as_deref().unwrap_or("For AI agents");
        if !heading.is_empty() {
            lines.push(format!("<p><strong>{}:</strong> {} publishes machine-readable descriptions of its public tools.</p>",esc(heading),esc(n.site_name.as_deref().unwrap_or(&self.opts.name))))
        }
        let mut rows = vec![];
        for (k, label) in [
            ("agents", "Agent guide"),
            ("agentsMarkdown", "Agent guide (Markdown)"),
            ("llmsTxt", "llms.txt"),
            ("aiCatalog", "AI Catalog"),
        ] {
            if let Some(href) = targets.get(k) {
                rows.push(format!("<li><a href=\"{}\">{label}</a></li>", esc(href)))
            }
        }
        if !rows.is_empty() {
            lines.push("<ul>".into());
            lines.extend(rows);
            lines.push("</ul>".into())
        }
        lines.push("</aside>".into());
        Ok(lines.join("\n"))
    }
}

/// Count tokens only after the final Markdown string is available.
pub type TokenCounter<'a> = &'a dyn Fn(&str) -> i64;
pub fn markdown_headers(
    body: &str,
    existing: &HeaderMap,
    count: Option<TokenCounter<'_>>,
) -> GatewayResult<HeaderMap> {
    let mut h = existing.clone();
    set(&mut h, "content-type", "text/markdown; charset=utf-8");
    discovery::vary(&mut h, "Accept");
    if let Some(count) = count {
        let n = count(body);
        if !(0..=9_007_199_254_740_991).contains(&n) {
            return Err(GatewayError::internal("Invalid Markdown token count"));
        }
        set(&mut h, "x-markdown-tokens", &n.to_string());
    }
    Ok(h)
}
/// Return None for requests that should continue to the host's HTML handler.
pub fn negotiate_markdown(
    method: &Method,
    accept: &str,
    existing: &HeaderMap,
    render: impl FnOnce() -> Option<String>,
    count: Option<TokenCounter<'_>>,
) -> GatewayResult<Option<Response>> {
    if method != Method::GET && method != Method::HEAD || !prefers_markdown(accept) {
        return Ok(None);
    }
    let Some(body) = render() else {
        return Ok(None);
    };
    let headers = markdown_headers(&body, existing, count)?;
    let mut response = Response::new(Body::from(body));
    *response.headers_mut() = headers;
    if method == Method::HEAD {
        head_only(&mut response);
    }
    Ok(Some(response))
}

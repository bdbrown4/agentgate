//! Extract facts directly from HTML tokens. A full rendering tree is unnecessary
//! for Doctor and can reconstruct the same unclosed formatting tags many times.
use super::*;
use html5ever::{
    LocalName,
    tokenizer::{
        BufferQueue, StartTag, Tag, Token, TokenSink, TokenSinkResult, Tokenizer, states::RawKind,
    },
};
use std::{cell::RefCell, collections::HashMap};

struct Sink(RefCell<Scan>);
impl TokenSink for Sink {
    type Handle = ();
    fn process_token(&self, token: Token, _: u64) -> TokenSinkResult<()> {
        let mut scan = self.0.borrow_mut();
        if scan.doc.limited {
            return TokenSinkResult::Continue;
        }
        match token {
            Token::TagToken(tag) => {
                scan.space();
                if tag.kind == StartTag {
                    return scan.start(tag);
                }
                scan.close(&tag.name);
            }
            Token::CharacterTokens(s) => {
                if let Some(raw) = &mut scan.json_ld {
                    raw.push_str(&s);
                } else if !scan.hidden() {
                    scan.doc.body.push_str(&s);
                }
            }
            _ => {}
        }
        TokenSinkResult::Continue
    }
}

// Track opening positions so an unmatched end tag costs a single lookup.
// Each matched element is pushed at most once and popped at most once.
struct Element {
    name: LocalName,
    prior: Option<usize>,
    hidden: bool,
    template: bool,
}
struct Form {
    depth: usize,
    valid: bool,
    submit: bool,
    fields: bool,
}
#[derive(Default)]
struct Scan {
    doc: Document,
    stack: Vec<Element>,
    positions: HashMap<LocalName, usize>,
    names: BTreeSet<String>,
    form: Option<Form>,
    json_ld: Option<String>,
    link_bytes: usize,
}

fn attr<'a>(tag: &'a Tag, key: &str) -> Option<&'a str> {
    tag.attrs
        .iter()
        .find(|a| &*a.name.local == key)
        .map(|a| a.value.as_ref())
}
fn raw(tag: &str) -> TokenSinkResult<()> {
    match tag {
        "script" => TokenSinkResult::RawData(RawKind::ScriptData),
        "style" | "xmp" | "iframe" | "noembed" | "noframes" => {
            TokenSinkResult::RawData(RawKind::Rawtext)
        }
        "title" | "textarea" => TokenSinkResult::RawData(RawKind::Rcdata),
        "plaintext" => TokenSinkResult::Plaintext,
        _ => TokenSinkResult::Continue,
    }
}
fn void(name: &str) -> bool {
    matches!(
        name,
        "area"
            | "base"
            | "br"
            | "col"
            | "embed"
            | "hr"
            | "img"
            | "input"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}
fn hidden(tag: &Tag) -> bool {
    static STYLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b").unwrap()
    });
    matches!(
        tag.name.as_ref(),
        "script" | "style" | "template" | "noscript" | "title" | "iframe" | "noframes" | "noembed"
    ) || attr(tag, "hidden").is_some()
        || attr(tag, "inert").is_some()
        || attr(tag, "aria-hidden").is_some_and(|v| v.eq_ignore_ascii_case("true"))
        || attr(tag, "style").is_some_and(|v| STYLE.is_match(v))
}
impl Scan {
    fn hidden(&self) -> bool {
        self.stack.last().is_some_and(|frame| frame.hidden)
    }
    fn space(&mut self) {
        if !self.hidden() && !self.doc.body.is_empty() && !self.doc.body.ends_with(' ') {
            self.doc.body.push(' ');
        }
    }
    fn finish_form(&mut self) {
        if let Some(form) = self.form.take()
            && form.valid
            && form.fields
            && form.submit
        {
            self.doc.complete += 1;
        }
    }
    fn form_control(&mut self, tag: &Tag) {
        let name = tag.name.as_ref();
        if name == "form"
            && self.form.is_none()
            && (attr(tag, "toolname").is_some() || attr(tag, "tooldescription").is_some())
        {
            self.doc.forms += 1;
            self.doc.automatic |= attr(tag, "toolautosubmit").is_some();
            let label = attr(tag, "toolname").unwrap_or_default();
            let valid = self.names.insert(label.into())
                && !label.is_empty()
                && attr(tag, "tooldescription").is_some_and(|v| !v.is_empty());
            self.form = Some(Form {
                depth: self.stack.len(),
                valid,
                submit: false,
                fields: false,
            });
            return;
        }
        let Some(form) = &mut self.form else {
            return;
        };
        if !matches!(name, "input" | "button" | "textarea" | "select")
            || attr(tag, "disabled").is_some()
        {
            return;
        }
        let kind = attr(tag, "type").unwrap_or_default().to_ascii_lowercase();
        if name == "button" && (kind.is_empty() || kind == "submit")
            || name == "input" && kind == "submit"
        {
            form.submit = true;
        } else if name != "button"
            && !matches!(kind.as_str(), "hidden" | "image" | "button" | "reset")
        {
            form.fields = true;
            form.valid &= attr(tag, "name").is_some_and(|s| !s.trim().is_empty())
                && attr(tag, "toolparamdescription").is_some_and(|s| !s.is_empty());
        }
    }
    fn links(&mut self, tag: &Tag) {
        let Some(href) = attr(tag, "href").and_then(|s| absolute(self.doc.base.as_ref(), s)) else {
            return;
        };
        let source = if &*tag.name == "a" {
            "body-link"
        } else {
            "head-metadata"
        };
        let media = link_media(attr(tag, "type").unwrap_or_default());
        let rel = attr(tag, "rel").unwrap_or_default();
        let parts = rel
            .split_whitespace()
            .chain(rel.trim().is_empty().then_some(""));
        for part in parts {
            self.link_bytes += href.len() + part.len() + media.len();
            if self.doc.links.len() >= 65536 || self.link_bytes > 8 << 20 {
                self.doc.limited = true;
                return;
            }
            self.doc.links.push(Link {
                rel: part.to_ascii_lowercase(),
                source,
                href: href.clone(),
                media: media.clone(),
            });
        }
    }
    fn start(&mut self, tag: Tag) -> TokenSinkResult<()> {
        let name = tag.name.as_ref();
        let template = self.stack.last().is_some_and(|f| f.template) || name == "template";
        // Hidden menus and noscript remain discoverable through raw HTML.
        // Script and style bodies are read as raw text, templates stay inert.
        if !template && matches!(name, "a" | "link") {
            self.links(&tag);
        }
        if !template
            && name == "script"
            && attr(&tag, "type").is_some_and(|s| link_media(s) == "application/ld+json")
        {
            self.json_ld = Some(String::new());
        }
        let hidden = self.hidden() || hidden(&tag);
        if !hidden {
            self.form_control(&tag);
        }
        if !void(name) {
            // Keep peak memory bounded even at the largest opt-in HTTP body limit.
            if self.stack.len() >= 131072 {
                self.doc.limited = true;
                return TokenSinkResult::Plaintext;
            }
            let prior = self.positions.insert(tag.name.clone(), self.stack.len());
            self.stack.push(Element {
                name: tag.name.clone(),
                prior,
                hidden,
                template,
            });
        }
        raw(name)
    }
    fn close(&mut self, name: &LocalName) {
        let Some(index) = self.positions.get(name).copied() else {
            return;
        };
        if &**name == "script"
            && let Some(raw) = self.json_ld.take()
        {
            if let Ok(ld) = decode(raw.as_bytes()) {
                self.doc.collect(&ld);
            } else {
                self.doc.invalid = true;
            }
        }
        if self.form.as_ref().is_some_and(|form| form.depth >= index) {
            self.finish_form();
        }
        for item in self.stack.drain(index..).rev() {
            if let Some(prev) = item.prior {
                self.positions.insert(item.name, prev);
            } else {
                self.positions.remove(&item.name);
            }
        }
    }
}

pub(super) fn parse(p: &Page) -> Document {
    let doc = Document {
        links: header_links(p),
        base: p.url.clone(),
        ..Default::default()
    };
    let sink = Sink(RefCell::new(Scan {
        doc,
        ..Default::default()
    }));
    let input = BufferQueue::default();
    input.push_back(p.body.as_str().into());
    let visitor = Tokenizer::new(sink, Default::default());
    let _ = visitor.feed(&input);
    visitor.end();
    let mut state = visitor.sink.0.into_inner();
    state.finish_form();
    state.doc.invalid |= state.json_ld.is_some();
    state.doc
}

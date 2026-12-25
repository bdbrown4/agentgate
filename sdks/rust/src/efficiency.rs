//! Measure fixture cost locally. Reports only contain counts and public advice.
use crate::doctor::baseline::canonical;
use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fmt::Write,
    sync::LazyLock,
};

pub const LIMIT: usize = 4 * 1024 * 1024;
static IMAGE_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:img|image|photo|thumbnail)s?(?:[_-]?(?:url|src)s?)?$").unwrap()
});
static SUFFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$").unwrap());

pub fn pick_fields(value: &Value, fields: &[&str]) -> Value {
    Value::Object(
        fields
            .iter()
            .filter_map(|&k| value.get(k).map(|v| (k.to_owned(), v.clone())))
            .collect(),
    )
}
/// The projection only runs once, when the caller explicitly opts in.
pub fn select_response<T>(
    value: T,
    mode: Option<&str>,
    compact: impl FnOnce(T) -> T,
) -> Result<T, &'static str> {
    match mode {
        None | Some("full") => Ok(value),
        Some("compact") => Ok(compact(value)),
        _ => Err("Expected a full or compact response mode"),
    }
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EfficiencyReport {
    pub bytes: usize,
    pub estimated_tokens: usize,
    pub repeated_objects: usize,
    pub repeated_image_urls: usize,
    pub text_mirror: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u64>,
    pub over_budget: bool,
    pub recommendations: Vec<&'static str>,
}
#[derive(Default)]
struct Measure {
    bytes: usize,
    count: usize,
}
impl Measure {
    fn visit(&mut self, v: &Value, depth: usize) -> Result<(), &'static str> {
        const ERROR: &str = "Tool result exceeds 4 MiB, 100,000 values or depth 64";
        self.count += 1;
        if self.count > 100000 || self.bytes > LIMIT || depth > 64 {
            return Err(ERROR);
        }
        match v {
            Value::Object(o) => {
                self.bytes += 2 + o.len().saturating_sub(1);
                for (k, val) in o {
                    if k.len() > LIMIT {
                        return Err(ERROR);
                    }
                    self.bytes += json!(k).to_string().len() + 1;
                    self.visit(val, depth + 1)?;
                }
            }
            Value::Array(a) => {
                self.bytes += 2 + a.len().saturating_sub(1);
                for val in a {
                    self.visit(val, depth + 1)?
                }
            }
            Value::String(s) if s.len() > LIMIT => return Err(ERROR),
            _ => self.bytes += canonical(v, "data").len(),
        }
        if self.bytes > LIMIT {
            return Err(ERROR);
        }
        Ok(())
    }
}
fn mirror(content: &Value, structured: &Value) -> bool {
    let Some(parts) = content.as_array() else {
        return false;
    };
    let target = canonical(structured, "data");
    parts
        .iter()
        .filter(|v| v["type"] == "text")
        .filter_map(|p| p["text"].as_str())
        .filter(|t| t.trim_start().starts_with('{'))
        .take(8)
        .filter_map(|raw| serde_json::from_str::<Value>(raw).ok())
        .any(|other| {
            other.is_object()
                && Measure::default().visit(&other, 0).is_ok()
                && canonical(&other, "data") == target
        })
}
#[derive(Default)]
struct Repeats {
    ids: HashMap<String, usize>,
    images: HashSet<String>,
    repeated: usize,
}
impl Repeats {
    fn walk(&mut self, v: &Value, image: bool) -> (usize, usize) {
        let mut count = 0;
        let mut key = String::new();
        match v {
            Value::Object(map) => {
                key.push('{');
                let mut pairs = map.iter().collect::<Vec<_>>();
                pairs.sort_unstable_by_key(|v| v.0);
                for (name, item) in pairs {
                    let hint = IMAGE_FIELD.is_match(name)
                        || image
                            && matches!(name.to_ascii_lowercase().as_str(), "url" | "src" | "href");
                    let (id, n) = self.walk(item, hint);
                    count += n;
                    let _ = write!(key, "{}:{id},", json!(name));
                }
                key.push('}');
            }
            Value::Array(list) => {
                key.push('[');
                for item in list {
                    let (id, n) = self.walk(item, image);
                    count += n;
                    let _ = write!(key, "{id},");
                }
                key.push(']');
            }
            _ => {
                if let Some(raw) = v.as_str() {
                    let lower = raw.to_ascii_lowercase();
                    if (raw.starts_with('/')
                        || lower.starts_with("https://")
                        || lower.starts_with("http://"))
                        && (image
                            || SUFFIX.is_match(raw.split(['?', '#']).next().unwrap_or_default()))
                        && !self.images.insert(raw.into())
                    {
                        self.repeated += 1;
                    }
                }
                key = canonical(v, "data");
            }
        }
        if let Some(n) = self.ids.get(&key) {
            return (*n, if v.is_object() { 1 } else { count });
        }
        let n = self.ids.len();
        self.ids.insert(key, n);
        (n, count)
    }
}
/// Count bytes in the full envelope. Look for repeats inside structuredContent when present.
pub fn analyze_tool_result(
    value: &Value,
    max_bytes: Option<u64>,
) -> Result<EfficiencyReport, &'static str> {
    if max_bytes.is_some_and(|n| n > 9_007_199_254_740_991) {
        return Err("Invalid byte budget");
    }
    let mut measure = Measure::default();
    measure.visit(value, 0)?;
    let bytes = measure.bytes;
    let result = if value["jsonrpc"] == "2.0" {
        value.get("result").unwrap_or(value)
    } else {
        value
    };
    let content = result.get("structuredContent").filter(|v| v.is_object());
    let text_mirror = content.is_some_and(|v| mirror(&result["content"], v));
    let mut repeats = Repeats::default();
    let repeated_objects = repeats.walk(content.unwrap_or(result), false).1;
    let repeated_image_urls = repeats.repeated;
    let over_budget = max_bytes.is_some_and(|n| bytes as u64 > n);
    let mut recommendations = Vec::new();
    if over_budget {
        recommendations
            .push("Consider pagination or an opt-in compact response to meet the byte budget.")
    }
    if repeated_objects > 0 {
        recommendations.push("Return each repeated record once and use stable references where clients support them.")
    }
    if repeated_image_urls > 0 {
        recommendations.push("Consider moving repeated image URLs to a detail view.")
    }
    if text_mirror {
        recommendations.push("The JSON text mirrors structured content. Keep compatibility copies in sync when simplifying the data.")
    }
    Ok(EfficiencyReport {
        bytes,
        estimated_tokens: bytes.div_ceil(4),
        repeated_objects,
        repeated_image_urls,
        text_mirror,
        max_bytes,
        over_budget,
        recommendations,
    })
}

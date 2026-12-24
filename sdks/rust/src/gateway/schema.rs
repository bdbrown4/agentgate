//! Local-only validation with bounded recursion, evaluation work and regex compilation.
use super::{GatewayError, GatewayResult};
use base64::prelude::*;
use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use url::Url;
const OMIT: &str = "x-agentgate-compact";
const UNSUPPORTED: &str = "not if then else dependentRequired dependentSchemas dependencies minProperties maxProperties propertyNames patternProperties unevaluatedProperties additionalItems prefixItems contains minContains maxContains unevaluatedItems multipleOf $dynamicRef $recursiveRef";

fn has(v: &Value, keys: &str) -> bool {
    keys.split_whitespace().any(|k| v.get(k).is_some())
}

fn format_ok(key: &str, s: &str) -> bool {
    let matches = |pattern: &str| Regex::new(pattern).is_ok_and(|r| r.is_match(s));
    match key {
        "date" => {
            matches(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
                && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
        }
        "time" => matches(
            r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:[zZ]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$",
        ),
        "date-time" => {
            s.is_ascii()
                && s.len() > 10
                && matches!(s.as_bytes()[10], b'T' | b't')
                && format_ok("date", &s[..10])
                && format_ok("time", &s[11..])
        }
        "ipv4" => s.parse::<std::net::Ipv4Addr>().is_ok(),
        "ipv6" => s.parse::<std::net::Ipv6Addr>().is_ok(),
        "hostname" => {
            s.len() <= 253
                && s.split('.').all(|part| {
                    !part.is_empty()
                        && part.len() <= 63
                        && !part.starts_with('-')
                        && !part.ends_with('-')
                        && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
        }
        "email" => {
            s.len() <= 254
                && s.split_once('@').is_some_and(|(local, host)| {
                    local.len() <= 64
                        && local.split('.').all(|part| {
                            !part.is_empty()
                                && part.bytes().all(|b| {
                                    b.is_ascii_alphanumeric() || b"!#$%&'*+/=?^_`{|}~-".contains(&b)
                                })
                        })
                        && format_ok("hostname", host)
                })
        }
        "byte" => BASE64_STANDARD.decode(s).is_ok(),
        "uuid" => s.len() == 36 && uuid::Uuid::parse_str(s).is_ok(),
        "uri" | "url" | "uri-reference" => {
            if s.chars()
                .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
            {
                return false;
            }
            let u = if key == "uri-reference" {
                Url::parse("https://example.org/").and_then(|base| base.join(s))
            } else {
                Url::parse(s)
            };
            u.is_ok_and(|address| key != "url" || matches!(address.scheme(), "http" | "https"))
        }
        _ => true,
    }
}

enum Failure {
    Mismatch(String),
    Schema(&'static str),
}
struct Work<'a> {
    root: &'a Value,
    remaining: usize,
    pattern_budget: usize,
    patterns: HashMap<String, Regex>,
}
impl Work<'_> {
    fn visit(&mut self, s: &Value, v: &Value, depth: usize, path: &str) -> Result<(), Failure> {
        let mismatch = |msg: &str| Failure::Mismatch(format!("{path}: {msg}"));
        let invalid = || Failure::Schema("invalid or unsupported schema");
        if self.remaining == 0 || depth > 64 {
            return Err(Failure::Schema("schema validation exceeds the work limit"));
        }
        self.remaining -= 1;
        if let Some(allowed) = s.as_bool() {
            return if allowed {
                Ok(())
            } else {
                Err(mismatch("not permitted"))
            };
        }
        if !s.is_object() || has(s, UNSUPPORTED) {
            return Err(invalid());
        }
        if let Some(reference) = s.get("$ref") {
            let raw = reference
                .as_str()
                .and_then(|s| s.strip_prefix('#'))
                .ok_or_else(invalid)?;
            let pointer = percent_encoding::percent_decode_str(raw)
                .decode_utf8()
                .map_err(|_| invalid())?;
            let resolved = self.root.pointer(&pointer).ok_or_else(invalid)?;
            self.visit(resolved, v, depth + 1, path)?;
        }
        for k in ["oneOf", "anyOf", "allOf"] {
            if let Some(set) = s.get(k) {
                let choices = set
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .ok_or_else(invalid)?;
                let mut count = 0;
                for item in choices {
                    match self.visit(item, v, depth + 1, path) {
                        Ok(()) => count += 1,
                        Err(Failure::Mismatch(_)) => (),
                        Err(e) => return Err(e),
                    }
                }
                if count == 0
                    || k == "oneOf" && count != 1
                    || k == "allOf" && count != choices.len()
                {
                    return Err(mismatch(k));
                }
            }
        }
        if let Some(t) = s.get("type") {
            let mut accepted = false;
            for kind in t.as_array().map_or(std::slice::from_ref(t), Vec::as_slice) {
                accepted |= match kind.as_str().unwrap_or_default() {
                    "object" => v.is_object(),
                    "array" => v.is_array(),
                    "string" => v.is_string(),
                    "integer" => v.as_f64().is_some_and(|f| f.fract() == 0.0),
                    "number" => v.is_number(),
                    "null" => v.is_null(),
                    "boolean" => v.is_boolean(),
                    _ => return Err(invalid()),
                }
            }
            if !accepted {
                return Err(mismatch(&format!("expected {t}")));
            }
        }
        if s.get("const").is_some_and(|x| x != v)
            || s.get("enum")
                .is_some_and(|items| !items.as_array().is_some_and(|a| a.contains(v)))
        {
            return Err(mismatch("unexpected value"));
        }
        if let Some(n) = v.as_f64() {
            for k in ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] {
                if let Some(limit) = s.get(k) {
                    let number = limit.as_f64().ok_or_else(invalid)?;
                    if match k {
                        "minimum" => n < number,
                        "maximum" => n > number,
                        "exclusiveMinimum" => n <= number,
                        _ => n >= number,
                    } {
                        return Err(mismatch(k));
                    }
                }
            }
        }
        let outside = |n: usize, key: &str| {
            s[format!("min{key}")]
                .as_u64()
                .is_some_and(|min| (n as u64) < min)
                || s[format!("max{key}")]
                    .as_u64()
                    .is_some_and(|max| n as u64 > max)
        };
        if let Some(map) = v.as_object() {
            if let Some(list) = s["required"].as_array() {
                for k in list {
                    let name = k.as_str().ok_or_else(invalid)?;
                    if !map.contains_key(name) {
                        return Err(Failure::Mismatch(format!("{path}.{name}: required")));
                    }
                }
            }
            for (key, item) in map {
                if let Some(rule) = s["properties"]
                    .get(key)
                    .or_else(|| s.get("additionalProperties"))
                {
                    self.visit(rule, item, depth + 1, &format!("{path}.{key}"))?
                }
            }
        }
        if let Some(items) = v.as_array() {
            if outside(items.len(), "Items") {
                return Err(mismatch("array size outside bounds"));
            }
            let mut seen = HashSet::new();
            for (i, item) in items.iter().enumerate() {
                if s["uniqueItems"] == true && !seen.insert(item.to_string()) {
                    return Err(mismatch("duplicate items"));
                }
                if let Some(rule) = s.get("items") {
                    self.visit(rule, item, depth + 1, &format!("{path}[{i}]"))?
                }
            }
        }
        if let Some(text) = v.as_str() {
            let size = text.chars().count();
            if outside(size, "Length") {
                return Err(mismatch("string length outside bounds"));
            }
            if let Some(pattern) = s.get("pattern") {
                let p = pattern.as_str().ok_or_else(invalid)?;
                if size > 4096 || p.len() > 512 {
                    return Err(invalid());
                }
                self.pattern_budget = self
                    .pattern_budget
                    .checked_sub((size + 1) * (p.len() + 1))
                    .ok_or_else(invalid)?;
                if !self.patterns.contains_key(p) {
                    let compiled = RegexBuilder::new(p)
                        .size_limit(1 << 20)
                        .build()
                        .map_err(|_| invalid())?;
                    self.patterns.insert(p.into(), compiled);
                }
                if !self.patterns[p].is_match(text) {
                    return Err(mismatch("pattern mismatch"));
                }
            }
            if s["format"]
                .as_str()
                .is_some_and(|fmt| !format_ok(fmt, text))
            {
                return Err(mismatch("invalid format"));
            }
        }
        Ok(())
    }
}

/// Returns a validation failure, without exposing input values or following remote references.
pub fn validate(schema: &Value, data: &Value, output: bool) -> Result<(), String> {
    let mut work = Work {
        root: schema,
        remaining: if output { 500_000 } else { 50_000 },
        pattern_budget: 8_000_000,
        patterns: HashMap::new(),
    };
    work.visit(schema, data, 0, "$").map_err(|e| match e {
        Failure::Schema(message) => message.to_owned(),
        Failure::Mismatch(msg) => msg,
    })
}

pub(super) enum Projection {
    Remove,
    Array(Box<Self>),
    Fields(HashMap<String, Self>),
}
impl Projection {
    pub(super) fn apply(&self, value: &mut Value) {
        match self {
            Self::Remove => (),
            Self::Array(plan) => {
                if let Some(list) = value.as_array_mut() {
                    for item in list {
                        plan.apply(item)
                    }
                }
            }
            Self::Fields(changes) => {
                if let Some(map) = value.as_object_mut() {
                    for (k, plan) in changes {
                        if matches!(plan, Self::Remove) {
                            map.remove(k);
                        } else if let Some(child) = map.get_mut(k) {
                            plan.apply(child)
                        }
                    }
                }
            }
        }
    }
}
fn bad() -> GatewayError {
    GatewayError::internal("Invalid or ambiguous compact projection")
}
fn walk(
    n: &mut Value,
    named: bool,
    refs: &mut bool,
    depth: usize,
) -> GatewayResult<Option<(Value, Projection)>> {
    if depth > 64 {
        return Err(bad());
    }
    if !n.is_object() {
        return Ok(None);
    }
    *refs |= has(
        n,
        "$ref $id $dynamicRef $anchor $dynamicAnchor $recursiveRef $recursiveAnchor",
    );
    let omit = n.get(OMIT).is_some();
    if omit && (!named || n[OMIT] != "omit") {
        return Err(bad());
    }
    n.as_object_mut().unwrap().remove(OMIT);
    for key in UNSUPPORTED.split_whitespace().chain([
        "$defs",
        "definitions",
        "allOf",
        "oneOf",
        "anyOf",
        "additionalProperties",
        "contentSchema",
    ]) {
        if n.get(key)
            .is_some_and(|sub| sub.to_string().contains("\"x-agentgate-compact\""))
        {
            return Err(bad());
        }
    }
    let mut changes = HashMap::new();
    let mut small = n.clone();
    let closed = n["additionalProperties"] == false;
    if let Some(props) = n.get_mut("properties").and_then(Value::as_object_mut) {
        for (k, v) in props {
            if let Some((smaller, plan)) = walk(v, true, refs, depth + 1)? {
                if closed && matches!(plan, Projection::Remove) {
                    small["properties"].as_object_mut().unwrap().remove(k);
                } else {
                    small["properties"][k] = smaller;
                }
                changes.insert(k.clone(), plan);
            }
        }
    }
    let item = match n.get_mut("items") {
        Some(v) => walk(v, false, refs, depth + 1)?,
        None => None,
    };
    if omit {
        return Ok(Some((false.into(), Projection::Remove)));
    }
    if item.is_none() && changes.is_empty() {
        return Ok(None);
    }
    if item.is_some() && !changes.is_empty()
        || has(n, UNSUPPORTED)
        || has(n, "oneOf anyOf allOf const enum")
    {
        return Err(bad());
    }
    let kind = if item.is_some() { "array" } else { "object" };
    if let Some(t) = n.get("type") {
        let types = t.as_array().map_or(std::slice::from_ref(t), Vec::as_slice);
        if !types.iter().any(|x| x == kind) || types.iter().any(|x| x != kind && x != "null") {
            return Err(bad());
        }
    }
    for key in ["default", "example", "examples"] {
        small.as_object_mut().unwrap().remove(key);
    }
    if let Some((reduced, plan)) = item {
        small["items"] = reduced;
        small.as_object_mut().unwrap().remove("uniqueItems");
        return Ok(Some((small, Projection::Array(Box::new(plan)))));
    }
    if let Some(required) = small.get_mut("required").and_then(Value::as_array_mut) {
        required.retain(|v| {
            !matches!(
                changes.get(v.as_str().unwrap_or_default()),
                Some(Projection::Remove)
            )
        });
    }
    Ok(Some((small, Projection::Fields(changes))))
}
pub(super) fn compact(info: &mut Value) -> GatewayResult<Option<Projection>> {
    let Some(output) = info.get_mut("outputSchema") else {
        return Ok(None);
    };
    let mut refs = false;
    let Some((small, plan)) = walk(output, false, &mut refs, 0)? else {
        return Ok(None);
    };
    if refs || output["type"] != "object" {
        return Err(bad());
    }
    let full = output.take();
    *output = json!({"type":"object","anyOf":[full,small]});
    let input = &mut info["inputSchema"];
    if input["type"] != "object"
        || has(input, UNSUPPORTED)
        || has(input, "$ref allOf anyOf oneOf const enum")
        || input["properties"].get("responseMode").is_some()
        || input["required"]
            .as_array()
            .is_some_and(|v| v.iter().any(|x| x == "responseMode"))
    {
        return Err(bad());
    }
    if input.get("properties").is_some_and(|v| !v.is_object()) {
        return Err(bad());
    }
    input["properties"]["responseMode"] = json!({"type":"string","enum":["full","compact"],"default":"full","description":"Choose compact to omit optional detail. Full is the default."});
    let desc = info["description"].as_str().unwrap_or_default().trim();
    info["description"] = format!(
        "{desc} Use responseMode: \"compact\" for a smaller result. Omit it for the full result."
    )
    .trim()
    .into();
    Ok(Some(plan))
}

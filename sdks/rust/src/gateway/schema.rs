//! Local-only validation with bounded recursion, evaluation work and regex compilation.
use super::schema_pattern::Pattern;
use super::{GatewayError, GatewayResult};
use base64::prelude::*;
use regex::Regex;
use serde_json::{Number, Value, json};
use std::collections::{HashMap, HashSet};
use std::{cmp::Ordering, fmt, sync::LazyLock};
use url::Url;
const OMIT: &str = "x-agentgate-compact";
const UNSUPPORTED: &str = "not if then else dependentRequired dependentSchemas dependencies minProperties maxProperties propertyNames patternProperties unevaluatedProperties additionalItems prefixItems contains minContains maxContains unevaluatedItems multipleOf $dynamicRef $recursiveRef";

fn has(v: &Value, keys: &str) -> bool {
    keys.split_whitespace().any(|k| v.get(k).is_some())
}

fn valid_escapes(text: &str, byte: u8) -> bool {
    let b = text.as_bytes();
    b.iter().enumerate().all(|(i, x)| {
        *x != byte
            || match byte {
                b'%' => {
                    b.get(i + 1).is_some_and(u8::is_ascii_hexdigit)
                        && b.get(i + 2).is_some_and(u8::is_ascii_hexdigit)
                }
                _ => matches!(b.get(i + 1), Some(b'0' | b'1')),
            }
    })
}

fn format_ok(key: &str, s: &str) -> bool {
    static DATE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$").unwrap());
    static TIME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:[zZ]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$").unwrap()
    });
    static WEB: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)^https?://").unwrap());
    match key {
        "date" => DATE.is_match(s) && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok(),
        "time" => TIME.is_match(s),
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
            if !valid_escapes(s, b'%')
                || s.contains('\u{feff}')
                || (key == "url" && !WEB.is_match(s))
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

// Carry borrowed path segments through successful validation. In particular,
// never recopy a caller-supplied property name once per element in an array.
enum Path<'a> {
    Root,
    Key(&'a Path<'a>, &'a str),
    Item(&'a Path<'a>, usize),
}
impl fmt::Display for Path<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Root => f.write_str("$"),
            Self::Key(parent, key) if key.len() > 256 => write!(f, "{parent}.…"),
            Self::Key(parent, key) => write!(f, "{parent}.{key}"),
            Self::Item(parent, index) => write!(f, "{parent}[{index}]"),
        }
    }
}

// Casting an integer to f64 first would round adjacent 64-bit ids to the
// same value. Compare integers in i128 and only inspect fractional residue
// for a mixed integer/float pair. serde_json rejects non-finite floats.
fn compare(a: &Number, b: &Number) -> Ordering {
    fn integer(n: &Number) -> Option<i128> {
        n.as_i64()
            .map(i128::from)
            .or_else(|| n.as_u64().map(i128::from))
    }
    fn mixed(i: i128, x: f64) -> Ordering {
        i.cmp(&(x as i128))
            .then_with(|| 0.0f64.partial_cmp(&x.fract()).unwrap())
    }
    match (integer(a), integer(b)) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(x), None) => mixed(x, b.as_f64().unwrap()),
        (None, Some(y)) => mixed(y, a.as_f64().unwrap()).reverse(),
        (None, None) => a
            .as_f64()
            .unwrap()
            .partial_cmp(&b.as_f64().unwrap())
            .unwrap(),
    }
}

enum Failure {
    Mismatch(String),
    Schema(&'static str),
}
struct Work<'a> {
    root: &'a Value,
    remaining: usize,
    strict_formats: bool,
    pattern_budget: usize,
    patterns: HashMap<String, Pattern>,
    source_budget: usize,
}
impl Work<'_> {
    fn charge(&mut self, depth: usize) -> Result<(), Failure> {
        if depth > 64 {
            return Err(Failure::Schema("schema nesting exceeds the depth limit"));
        }
        if self.remaining == 0 {
            return Err(Failure::Schema("schema validation exceeds the work limit"));
        }
        self.remaining -= 1;
        Ok(())
    }
    fn charge_tree(&mut self, v: &Value, depth: usize) -> Result<(), Failure> {
        self.charge(depth)?;
        match v {
            Value::Object(map) => {
                for item in map.values() {
                    self.charge_tree(item, depth + 1)?
                }
            }
            Value::Array(arr) => {
                for item in arr {
                    self.charge_tree(item, depth + 1)?
                }
            }
            _ => (),
        }
        Ok(())
    }
    fn equal(&mut self, a: &Value, b: &Value, depth: usize) -> Result<bool, Failure> {
        self.charge(depth)?;
        Ok(match (a, b) {
            (Value::Number(x), Value::Number(y)) => compare(x, y).is_eq(),
            (Value::Array(left), Value::Array(right)) if left.len() == right.len() => {
                for (x, y) in left.iter().zip(right) {
                    if !self.equal(x, y, depth + 1)? {
                        return Ok(false);
                    }
                }
                true
            }
            (Value::Object(left), Value::Object(right)) if left.len() == right.len() => {
                for (k, x) in left {
                    let Some(y) = right.get(k) else {
                        return Ok(false);
                    };
                    if !self.equal(x, y, depth + 1)? {
                        return Ok(false);
                    }
                }
                true
            }
            _ => a == b,
        })
    }

    fn visit(
        &mut self,
        s: &Value,
        v: &Value,
        depth: usize,
        path: &Path<'_>,
    ) -> Result<(), Failure> {
        let mismatch = |msg: &str| Failure::Mismatch(format!("{path}: {msg}"));
        let invalid = || Failure::Schema("invalid or unsupported schema");
        self.charge(depth)?;
        if let Some(allowed) = s.as_bool() {
            return if allowed {
                Ok(())
            } else {
                Err(mismatch("not allowed"))
            };
        }
        if !s.is_object() {
            return Err(invalid());
        }
        if let Some(t) = s.get("type") {
            if t.as_array().is_some_and(Vec::is_empty) {
                return Err(invalid());
            }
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
        if has(s, UNSUPPORTED) {
            return Err(invalid());
        }
        for key in ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] {
            if let Some(raw) = s.get(key) {
                let limit = raw.as_number().ok_or_else(invalid)?;
                if let Some(n) = v.as_number() {
                    let order = compare(n, limit);
                    if match key {
                        "minimum" => order.is_lt(),
                        "maximum" => order.is_gt(),
                        "exclusiveMinimum" => order.is_le(),
                        _ => order.is_ge(),
                    } {
                        return Err(mismatch(key));
                    }
                }
            }
        }
        for k in ["minLength", "maxLength", "minItems", "maxItems"] {
            if let Some(bound) = s.get(k)
                && !bound.as_f64().is_some_and(|n| n >= 0.0 && n.fract() == 0.0)
            {
                return Err(invalid());
            }
        }
        if let Some(required) = s.get("required")
            && !required
                .as_array()
                .is_some_and(|list| list.iter().all(Value::is_string))
        {
            return Err(invalid());
        }
        if let Some(reference) = s.get("$ref") {
            let raw = reference
                .as_str()
                .and_then(|s| s.strip_prefix('#'))
                .ok_or_else(invalid)?;
            if !valid_escapes(raw, b'%') {
                return Err(invalid());
            }
            let pointer = percent_encoding::percent_decode_str(raw)
                .decode_utf8()
                .map_err(|_| invalid())?;
            if !valid_escapes(&pointer, b'~') {
                return Err(invalid());
            }
            let resolved = self.root.pointer(&pointer).ok_or_else(invalid)?;
            self.visit(resolved, v, depth + 1, path)?;
        }
        for k in ["allOf", "anyOf", "oneOf"] {
            if let Some(set) = s.get(k) {
                let choices = set
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .ok_or_else(invalid)?;
                let mut count = 0;
                for item in choices {
                    match self.visit(item, v, depth + 1, path) {
                        Ok(()) => count += 1,
                        Err(Failure::Mismatch(_)) if k != "allOf" => (),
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
        if let Some(expected) = s.get("const")
            && !self.equal(expected, v, depth)?
        {
            return Err(mismatch("unexpected value"));
        }
        if let Some(items) = s.get("enum") {
            let mut matched = false;
            for item in items.as_array().ok_or_else(invalid)? {
                if self.equal(item, v, depth)? {
                    matched = true;
                    break;
                }
            }
            if !matched {
                return Err(mismatch("outside enum"));
            }
        }
        let outside = |n: usize, min: &str, max: &str| {
            s[min].as_f64().is_some_and(|m| (n as f64) < m)
                || s[max].as_f64().is_some_and(|m| n as f64 > m)
        };
        if let Some(map) = v.as_object() {
            if let Some(list) = s["required"].as_array() {
                for k in list {
                    let name = k.as_str().ok_or_else(invalid)?;
                    if !map.contains_key(name) {
                        return Err(Failure::Mismatch(format!(
                            "{}: required",
                            Path::Key(path, name)
                        )));
                    }
                }
            }
            for (key, item) in map {
                let rule = if let Some(child) = s["properties"].get(key) {
                    Some(child)
                } else {
                    match s.get("additionalProperties") {
                        Some(Value::Bool(true)) | None => None,
                        Some(Value::Bool(false)) => return Err(mismatch("not allowed")),
                        other => other,
                    }
                };
                if let Some(rule) = rule {
                    self.visit(rule, item, depth + 1, &Path::Key(path, key))?
                }
            }
        }
        if let Some(items) = v.as_array() {
            if outside(items.len(), "minItems", "maxItems") {
                return Err(mismatch("array size outside bounds"));
            }
            if let Some(unique) = s.get("uniqueItems") {
                if !unique.is_boolean() {
                    return Err(invalid());
                }
                if unique == true {
                    let mut seen = HashSet::new();
                    for item in items {
                        self.charge_tree(item, depth + 1)?;
                        if !seen.insert(crate::doctor::baseline::argument_json(item)) {
                            return Err(mismatch("duplicate items"));
                        }
                    }
                }
            }
            if let Some(rule) = s.get("items") {
                for (i, item) in items.iter().enumerate() {
                    self.visit(rule, item, depth + 1, &Path::Item(path, i))?;
                }
            }
        }
        if let Some(text) = v.as_str() {
            let size = text.chars().count();
            if outside(size, "minLength", "maxLength") {
                return Err(mismatch("string length outside bounds"));
            }
            if let Some(pattern) = s.get("pattern") {
                let p = pattern.as_str().ok_or_else(invalid)?;
                let size = text.encode_utf16().count();
                let width = p.encode_utf16().count();
                if size > 4096 || width > 512 {
                    return Err(invalid());
                }
                self.pattern_budget = self
                    .pattern_budget
                    .checked_sub((size + 1) * (width + 1))
                    .ok_or(Failure::Schema("pattern validation exceeds the work limit"))?;
                if !self.patterns.contains_key(p) {
                    self.source_budget =
                        self.source_budget
                            .checked_sub(width + 1)
                            .ok_or(Failure::Schema(
                                "pattern compilation exceeds the work limit",
                            ))?;
                    let compiled = Pattern::compile(p).map_err(|_| invalid())?;
                    self.patterns.insert(p.into(), compiled);
                }
                if !self.patterns[p].is_match(text) {
                    return Err(mismatch("pattern mismatch"));
                }
            }
            if let Some(raw) = s.get("format") {
                let fmt = raw.as_str().ok_or_else(invalid)?;
                if self.strict_formats
                    && !matches!(
                        fmt,
                        "password"
                            | "byte"
                            | "date"
                            | "time"
                            | "date-time"
                            | "email"
                            | "hostname"
                            | "ipv4"
                            | "ipv6"
                            | "uuid"
                            | "uri"
                            | "uri-reference"
                            | "url"
                    )
                {
                    return Err(invalid());
                }
                if !format_ok(fmt, text) {
                    return Err(mismatch("invalid format"));
                }
            }
        }
        Ok(())
    }
}

/// Returns a validation failure, without exposing input values or following remote references.
pub fn validate(schema: &Value, data: &Value, output: bool) -> Result<(), String> {
    validate_with_options(schema, data, output, false)
}

/// As in validate(), optionally treat unrecognized string formats as a schema error.
pub fn validate_with_options(
    schema: &Value,
    data: &Value,
    output: bool,
    strict_formats: bool,
) -> Result<(), String> {
    let mut work = Work {
        strict_formats,
        root: schema,
        remaining: if output { 500_000 } else { 50_000 },
        pattern_budget: 4_000_000,
        source_budget: 32_768,
        patterns: HashMap::new(),
    };
    work.visit(schema, data, 0, &Path::Root)
        .map_err(|e| match e {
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
    // Look for annotations only in subschemas. Literal data in examples,
    // defaults and enum members is never a projection instruction.
    let mut reject_marker = |v: &mut Value| -> GatewayResult<()> {
        if walk(v, false, refs, depth + 1)?.is_some() {
            return Err(bad());
        }
        Ok(())
    };
    for key in [
        "$defs",
        "definitions",
        "patternProperties",
        "dependentSchemas",
        "dependencies",
    ] {
        if let Some(map) = n.get_mut(key).and_then(Value::as_object_mut) {
            for child in map.values_mut() {
                reject_marker(child)?
            }
        }
    }
    for key in ["allOf", "anyOf", "oneOf", "items", "prefixItems"] {
        if let Some(options) = n.get_mut(key).and_then(Value::as_array_mut) {
            for child in options {
                reject_marker(child)?
            }
        }
    }
    for key in [
        "not",
        "if",
        "then",
        "else",
        "contains",
        "propertyNames",
        "additionalProperties",
        "additionalItems",
        "unevaluatedProperties",
        "unevaluatedItems",
        "contentSchema",
    ] {
        if let Some(child) = n.get_mut(key) {
            reject_marker(child)?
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
        || has(
            n,
            "oneOf anyOf allOf const enum prefixItems not if then else dependencies dependentRequired dependentSchemas minProperties maxProperties patternProperties propertyNames unevaluatedProperties contains minContains maxContains additionalItems unevaluatedItems",
        )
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
        || has(
            input,
            "$ref $dynamicRef $recursiveRef allOf anyOf oneOf const enum not if minProperties maxProperties patternProperties dependentSchemas dependentRequired dependencies propertyNames",
        )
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

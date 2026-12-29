use super::{Fault, NAME, OptionsError, Probe, nonblank};
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use std::{collections::BTreeSet, fmt, fs, io::Read, path::Path};

// serde_json::Value normally uses the last duplicate key. A local execution
// plan must have exactly one interpretation, including for nested arguments.
struct Strict(Value);
impl<'de> Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct ReadValue;
        impl<'de> Visitor<'de> for ReadValue {
            type Value = Strict;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a unique-key JSON value")
            }
            fn visit_unit<E>(self) -> Result<Strict, E> {
                Ok(Strict(Value::Null))
            }
            fn visit_bool<E>(self, v: bool) -> Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_str<E>(self, v: &str) -> Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Strict, E> {
                Number::from_f64(v)
                    .map(|n| Strict(n.into()))
                    .ok_or_else(|| E::custom("nonfinite"))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Strict, A::Error> {
                let mut values = Vec::new();
                while let Some(Strict(v)) = a.next_element()? {
                    values.push(v)
                }
                Ok(Strict(Value::Array(values)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Strict, A::Error> {
                let mut values = Map::new();
                while let Some((k, Strict(v))) = a.next_entry::<String, Strict>()? {
                    if values.insert(k, v).is_some() {
                        return Err(de::Error::custom("duplicate key"));
                    }
                }
                Ok(Strict(Value::Object(values)))
            }
        }
        d.deserialize_any(ReadValue)
    }
}

fn bounded(v: &Value, depth: usize, local: bool) -> bool {
    if depth > 48 {
        return false;
    }
    match v {
        Value::Array(a) => a.iter().all(|x| bounded(x, depth + 1, local)),
        Value::Object(o) => o.iter().all(|(k, x)| {
            (!local || !matches!(k.as_str(), "__proto__" | "prototype" | "constructor"))
                && bounded(x, depth + 1, local)
        }),
        Value::Number(n) if local => n.as_f64().is_some_and(|v| v.abs() <= 9007199254740991.0),
        _ => true,
    }
}
pub(super) fn decode(bytes: &[u8]) -> Probe<Value> {
    let Strict(v) = serde_json::from_slice(bytes).map_err(|_| Fault::Protocol)?;
    if bounded(&v, 0, false) {
        Ok(v)
    } else {
        Err(Fault::Protocol)
    }
}

pub(super) fn plan(path: Option<&Path>, allow: &[String]) -> Result<Vec<Value>, OptionsError> {
    if path.is_none() && allow.is_empty() {
        return Ok(vec![]);
    }
    let p = path.ok_or(OptionsError)?;
    let name = p.to_string_lossy();
    if allow.is_empty() || name.starts_with("//") || name.starts_with(r"\\") {
        return Err(OptionsError);
    }
    let meta = p.symlink_metadata().map_err(|_| OptionsError)?;
    if !meta.is_file() || meta.len() > 65536 {
        return Err(OptionsError);
    }
    let mut bytes = Vec::new();
    fs::File::open(p)
        .map_err(|_| OptionsError)?
        .take(65537)
        .read_to_end(&mut bytes)
        .map_err(|_| OptionsError)?;
    if bytes.len() > 65536 {
        return Err(OptionsError);
    }
    let v = decode(&bytes).map_err(|_| OptionsError)?;
    let list = v["cases"].as_array().ok_or(OptionsError)?;
    if v.as_object().is_none_or(|o| o.len() != 1)
        || !bounded(&v, 0, true)
        || list.is_empty()
        || list.len() > 20
    {
        return Err(OptionsError);
    }
    let mut names = BTreeSet::new();
    for case in list {
        let name = case["tool"].as_str().ok_or(OptionsError)?;
        let expect = case["expect"].as_object().ok_or(OptionsError)?;
        if !NAME.is_match(name)
            || case.as_object().is_none_or(|o| o.len() != 3)
            || !case["arguments"].is_object()
            || expect.is_empty()
            || expect.contains_key("search") != list[0]["expect"].get("search").is_some()
            || !expect.iter().all(|(k, v)| match k.as_str() {
                "textIncludes" => nonblank(v),
                "structuredContent" => v.as_object().is_some_and(|o| !o.is_empty()),
                "search" => expect.len() == 1 && super::search::valid_rule(v, true),
                _ => false,
            })
        {
            return Err(OptionsError);
        }
        names.insert(name);
    }
    if names.len() != allow.len() || names != allow.iter().map(String::as_str).collect() {
        return Err(OptionsError);
    }
    Ok(list.clone())
}

fn valid_types(v: &Value, types: bool) -> bool {
    let list = if let Some(a) = v.as_array() {
        a.as_slice()
    } else if types {
        std::slice::from_ref(v)
    } else {
        return false;
    };
    let mut seen = BTreeSet::new();
    (!types || !list.is_empty())
        && list.iter().all(|s| {
            s.as_str().is_some_and(|n| {
                seen.insert(n)
                    && (!types
                        || matches!(
                            n,
                            "object"
                                | "number"
                                | "integer"
                                | "string"
                                | "boolean"
                                | "array"
                                | "null"
                        ))
            })
        })
}

pub(super) fn count(value: &Value) -> Option<u64> {
    value
        .as_f64()
        .filter(|n| (0.0..=9_007_199_254_740_991.0).contains(n) && n.fract() == 0.0)
        .map(|n| n as u64)
}

pub(super) fn schema(v: &Value, nested: bool) -> bool {
    if nested && v.is_boolean() {
        return true;
    }
    let Some(o) = v.as_object() else { return false };
    o.iter().all(|(k, x)| match k.as_str() {
        "type" => valid_types(x, true),
        "required" => {
            valid_types(x, false)
                && (v["additionalProperties"] != false
                    || o.contains_key("patternProperties")
                    || x.as_array().is_some_and(|keys| {
                        keys.iter()
                            .all(|n| v["properties"].get(n.as_str().unwrap_or("")).is_some())
                    }))
        }
        "properties" | "patternProperties" | "$defs" | "definitions" | "dependentSchemas" => x
            .as_object()
            .is_some_and(|a| a.values().all(|t| schema(t, true))),
        "items"
        | "contains"
        | "if"
        | "then"
        | "else"
        | "not"
        | "additionalProperties"
        | "propertyNames"
        | "unevaluatedProperties" => schema(x, true),
        "anyOf" | "oneOf" | "allOf" | "prefixItems" => x
            .as_array()
            .is_some_and(|a| !a.is_empty() && a.iter().all(|t| schema(t, true))),
        "$ref" | "format" | "pattern" | "title" | "description" => x.is_string(),
        "minimum" | "maximum" | "exclusiveMinimum" | "exclusiveMaximum" => x.is_number(),
        "minLength" | "maxLength" | "minItems" | "maxItems" | "minProperties" | "maxProperties" => {
            count(x).is_some()
        }
        "enum" => x.is_array(),
        _ => true,
    })
}

// JSON Schema numeric equality ignores representation (1 and 1.0). Case
// files are bounded to the interoperable numeric range in decode/plan.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(i, j)| same(i, j))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(key, i)| y.get(key).is_some_and(|j| same(i, j)))
        }
        _ => a == b,
    }
}

// Functional cases use the same bounded schema engine as gateway inputs.
pub(super) fn accepts(s: &Value, x: &Value) -> bool {
    s.is_object() && crate::gateway::schema::validate(s, x, false).is_ok()
}

fn valid_part(p: &Value) -> bool {
    match p["type"].as_str() {
        Some("text") => p["text"].is_string(),
        Some("image" | "audio") => p["data"].is_string() && p["mimeType"].is_string(),
        Some("resource_link") => p["name"].is_string() && p["uri"].is_string(),
        Some("resource") => {
            let r = &p["resource"];
            r["uri"].is_string() && (r["text"].is_string() || r["blob"].is_string())
        }
        _ => false,
    }
}

pub(super) fn matches(out: &Value, expect: &Value, modern: bool) -> bool {
    if out.get("isError").is_some_and(|v| v != false)
        || out.get("error").is_some()
        || out.get("resultType").is_some_and(|v| v != "complete")
        || !modern && out.get("structuredContent").is_some_and(|v| !v.is_object())
    {
        return false;
    }
    let Some(parts) = out["content"].as_array() else {
        return false;
    };
    parts.iter().all(valid_part)
        && expect["textIncludes"].as_str().is_none_or(|text| {
            parts.iter().any(|p| {
                p["type"] == "text" && p["text"].as_str().is_some_and(|s| s.contains(text))
            })
        })
        && expect
            .get("structuredContent")
            .is_none_or(|v| same(v, &out["structuredContent"]))
}

//! Resolve local Reference Objects separately from JSON Schema references.
//! A literal example, enum value or property named "$ref" is data.
use super::*;

fn pointer<'a>(doc: &'a Value, source: &Value) -> GatewayResult<(&'a Value, String)> {
    let raw = source
        .as_str()
        .and_then(|v| v.strip_prefix('#'))
        .ok_or_else(|| err("Only local OpenAPI references are supported"))?;
    let b = raw.as_bytes();
    if b.iter().enumerate().any(|(i, ch)| {
        *ch == b'%'
            && !(b.get(i + 1).is_some_and(u8::is_ascii_hexdigit)
                && b.get(i + 2).is_some_and(u8::is_ascii_hexdigit))
    }) {
        return Err(err("Invalid percent encoding in OpenAPI reference"));
    }
    let path = percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map_err(|_| err("Invalid OpenAPI reference"))?
        .into_owned();
    if !path.starts_with('/')
        || path
            .bytes()
            .enumerate()
            .any(|(i, c)| c == b'~' && !matches!(path.as_bytes().get(i + 1), Some(b'0' | b'1')))
    {
        return Err(err("Invalid OpenAPI reference"));
    }
    let value = doc.pointer(&path).ok_or_else(|| {
        err(&format!(
            "Unresolved OpenAPI reference {}",
            clean_metadata(raw, 256)
        ))
    })?;
    Ok((value, path))
}

pub(super) fn object<'a>(doc: &'a Value, mut value: &'a Value) -> GatewayResult<&'a Value> {
    let mut visited = HashSet::new();
    while let Some(reference) = value.get("$ref") {
        let (target, path) = pointer(doc, reference)?;
        if visited.len() >= 64 || !visited.insert(path) {
            return Err(err("Cyclic or excessive OpenAPI object references"));
        }
        value = target;
    }
    if !value.is_object() {
        return Err(err(
            "OpenAPI parameter and body references must identify objects",
        ));
    }
    Ok(value)
}

pub(super) fn schema(doc: &Value, value: &Value) -> GatewayResult {
    struct Expand<'a> {
        doc: &'a Value,
        legacy: bool,
        left: usize,
        active: HashSet<String>,
    }
    impl Expand<'_> {
        fn visit(&mut self, v: &Value, depth: usize) -> GatewayResult {
            if depth > 64 || self.left == 0 {
                return Err(err("OpenAPI reference expansion exceeds the import limit"));
            }
            self.left -= 1;
            if v.is_boolean() {
                return Ok(v.clone());
            }
            let map = v
                .as_object()
                .ok_or_else(|| err("Expected an OpenAPI schema"))?;
            let target = if let Some(reference) = map.get("$ref") {
                let (target, path) = pointer(self.doc, reference)?;
                if !self.active.insert(path.clone()) {
                    return Err(err("Recursive schemas require an application validator"));
                }
                let base = self.visit(target, depth + 1)?;
                self.active.remove(&path);
                if self.legacy || map.len() == 1 {
                    return Ok(base);
                }
                Some(base)
            } else {
                None
            };
            let mut result = Map::new();
            for (k, item) in map {
                let expanded = match k.as_str() {
                    "$ref" => continue,
                    "properties" | "$defs" | "definitions" => {
                        let fields = item
                            .as_object()
                            .ok_or_else(|| err("Expected an OpenAPI schema map"))?;
                        let mut props = Map::new();
                        for (name, schema) in fields {
                            props.insert(name.clone(), self.visit(schema, depth + 1)?);
                        }
                        Value::Object(props)
                    }
                    "anyOf" | "allOf" | "oneOf" => {
                        let list = item
                            .as_array()
                            .ok_or_else(|| err("Expected an OpenAPI schema list"))?;
                        Value::Array(
                            list.iter()
                                .map(|s| self.visit(s, depth + 1))
                                .collect::<GatewayResult<_>>()?,
                        )
                    }
                    "items" | "not" | "additionalProperties" => self.visit(item, depth + 1)?,
                    _ => item.clone(),
                };
                result.insert(k.clone(), expanded);
            }
            match target {
                Some(target) => Ok(json!({"allOf":[target,result]})),
                None => Ok(Value::Object(result)),
            }
        }
    }
    let version = doc["openapi"].as_str().unwrap_or_default();
    Expand {
        doc,
        legacy: version == "3.0" || version.starts_with("3.0."),
        left: 100_000,
        active: HashSet::new(),
    }
    .visit(value, 0)
}

fn children(v: &Value) -> impl Iterator<Item = &Value> {
    ["allOf", "anyOf", "oneOf"]
        .into_iter()
        .flat_map(|k| array(&v[k]))
}
fn read_only(v: &Value) -> bool {
    v["readOnly"] == true || children(v).any(read_only)
}
fn collect(v: &Value, blocked: &mut HashSet<String>) {
    if let Some(props) = v["properties"].as_object() {
        for (name, schema) in props {
            if read_only(schema) {
                blocked.insert(name.clone());
            }
        }
    }
    for child in children(v) {
        collect(child, blocked);
    }
}

/// A property can be declared in one allOf branch and required by another.
pub(super) fn writable(v: &mut Value) {
    fn walk(v: &mut Value, blocked: &HashSet<String>) {
        let Some(map) = v.as_object_mut() else {
            return;
        };
        if let Some(Value::Object(props)) = map.get_mut("properties") {
            props.retain(|name, _| !blocked.contains(name));
            for item in props.values_mut() {
                writable(item);
            }
        }
        if let Some(Value::Array(required)) = map.get_mut("required") {
            required.retain(|k| !k.as_str().is_some_and(|s| blocked.contains(s)));
            if required.is_empty() {
                map.remove("required");
            }
        }
        for key in ["items", "additionalProperties"] {
            if let Some(item) = map.get_mut(key) {
                writable(item);
            }
        }
        for key in ["allOf", "anyOf", "oneOf"] {
            if let Some(Value::Array(choices)) = map.get_mut(key) {
                for item in choices {
                    walk(item, blocked);
                }
            }
        }
    }
    let mut blocked = HashSet::new();
    collect(v, &mut blocked);
    walk(v, &blocked);
}

/// Hiding read-only inputs is insufficient when additionalProperties is true.
/// Refuse them even on direct handler calls, before any credentials are read.
pub(super) fn contains_read_only(schema: &Value, input: &Value) -> bool {
    if schema["readOnly"] == true || children(schema).any(|v| contains_read_only(v, input)) {
        return true;
    }
    if let Some(values) = input.as_object() {
        for (k, value) in values {
            if let Some(field) = schema["properties"]
                .get(k)
                .or_else(|| schema.get("additionalProperties"))
                && contains_read_only(field, value)
            {
                return true;
            }
        }
    }
    if let Some(values) = input.as_array()
        && let Some(item) = schema.get("items")
    {
        return values.iter().any(|value| contains_read_only(item, value));
    }
    false
}

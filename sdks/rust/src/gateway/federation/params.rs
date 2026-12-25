//! MCP 2026-07-28 parameter headers. Only the imported schema and the
//! validated argument values participate. Do not forward caller headers.
use super::*;
use axum::http::HeaderName;
use base64::prelude::*;

struct Binding {
    name: HeaderName,
    path: Vec<String>,
    kind: Kind,
}
enum Kind {
    Text,
    Integer,
    Boolean,
}

pub(super) fn encoded(value: &str) -> GatewayResult<HeaderValue> {
    let text = if value.bytes().all(|b| (32..=126).contains(&b))
        && !value.starts_with(' ')
        && !value.ends_with(' ')
        && !(value.starts_with("=?base64?") && value.ends_with("?="))
    {
        value.to_owned()
    } else {
        format!("=?base64?{}?=", BASE64_STANDARD.encode(value))
    };
    HeaderValue::from_str(&text).map_err(|_| invalid())
}

#[derive(Default)]
pub(super) struct Bindings(Vec<Binding>);
impl Bindings {
    pub(super) fn load(schema: &Value) -> GatewayResult<Self> {
        let mut found = Self::default();
        found.visit(schema, &mut Vec::new(), true, &mut HashSet::new())?;
        Ok(found)
    }
    fn visit(
        &mut self,
        node: &Value,
        path: &mut Vec<String>,
        reachable: bool,
        seen: &mut HashSet<HeaderName>,
    ) -> GatewayResult<()> {
        if let Some(value) = node.get("x-mcp-header") {
            let key = value
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?;
            check(reachable && !path.is_empty())?;
            let name = HeaderName::from_bytes(format!("Mcp-Param-{key}").as_bytes())
                .map_err(|_| invalid())?;
            check(seen.insert(name.clone()))?;
            let kind = match str_field(node, "type") {
                "string" => Kind::Text,
                "integer" => Kind::Integer,
                "boolean" => Kind::Boolean,
                _ => return Err(invalid()),
            };
            self.0.push(Binding {
                name,
                path: path.clone(),
                kind,
            });
        }
        if let Some(fields) = node["properties"].as_object() {
            for (key, field) in fields {
                path.push(key.clone());
                self.visit(field, path, reachable, seen)?;
                path.pop();
            }
        }
        // These locations do not identify a unique property of an argument.
        for key in [
            "items",
            "additionalProperties",
            "contains",
            "not",
            "if",
            "then",
            "else",
        ] {
            if let Some(child) = node.get(key) {
                self.visit(child, path, false, seen)?;
            }
        }
        for key in [
            "$defs",
            "definitions",
            "patternProperties",
            "dependentSchemas",
        ] {
            if let Some(map) = node[key].as_object() {
                for child in map.values() {
                    self.visit(child, path, false, seen)?;
                }
            }
        }
        for key in ["allOf", "oneOf", "anyOf", "prefixItems"] {
            if let Some(items) = node[key].as_array() {
                for child in items {
                    self.visit(child, path, false, seen)?;
                }
            }
        }
        Ok(())
    }

    pub(super) fn headers(&self, args: &Value) -> GatewayResult<HeaderMap> {
        let mut fields = HeaderMap::new();
        for binding in &self.0 {
            let Some(value) = binding
                .path
                .iter()
                .try_fold(args, |item, key| item.get(key))
            else {
                continue;
            };
            let field = match binding.kind {
                Kind::Text => encoded(value.as_str().ok_or_else(invalid)?)?,
                Kind::Boolean => encoded(if value.as_bool().ok_or_else(invalid)? {
                    "true"
                } else {
                    "false"
                })?,
                Kind::Integer => {
                    let number = value
                        .as_f64()
                        .filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
                        .ok_or_else(invalid)?;
                    encoded(&(number as i64).to_string())?
                }
            };
            fields
                .try_insert(binding.name.clone(), field)
                .map_err(|_| invalid())?;
        }
        Ok(fields)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn annotated_nested_values_use_their_wire_format() {
        let bindings = Bindings::load(&json!({"properties":{
            "region":{"type":"string","x-mcp-header":"Region"},
            "info":{"type":"object","properties":{
                "number":{"type":"integer","x-mcp-header":"Count"},
                "ok":{"type":"boolean","x-mcp-header":"Confirmed"}
            }}
        }}))
        .unwrap();
        assert!(bindings.headers(&json!({})).unwrap().is_empty());
        let fields = bindings
            .headers(&json!({"region":"Northeast","info":{"number":25.0,"ok":false}}))
            .unwrap();
        assert_eq!(fields["mcp-param-region"], "Northeast");
        assert_eq!(fields["mcp-param-count"], "25");
        assert_eq!(fields["mcp-param-confirmed"], "false");
        assert!(
            bindings
                .headers(&json!({"info":{"number":9007199254740992_u64}}))
                .is_err()
        );
        for value in ["bébé", " padded", "padded ", "a\r\nb", "=?base64?QQ==?="] {
            let fields = bindings.headers(&json!({"region":value})).unwrap();
            assert_eq!(
                fields["mcp-param-region"],
                format!("=?base64?{}?=", BASE64_STANDARD.encode(value))
            );
        }
    }
    #[test]
    fn invalid_and_conflicting_bindings_are_refused() {
        let field = json!({"type":"string","x-mcp-header":"Region"});
        for bad in [
            field.clone(),
            json!({"items":field}),
            json!({"properties":{"x":field,"y":{"type":"integer","x-mcp-header":"region"}}}),
            json!({"properties":{"x":{"type":"string","x-mcp-header":""}}}),
            json!({"properties":{"x":{"type":"string","x-mcp-header":"bad name"}}}),
            json!({"properties":{"x":{"type":"object","x-mcp-header":"Info"}}}),
            json!({"properties":{"x":{"oneOf":[field]}}}),
        ] {
            assert!(Bindings::load(&bad).is_err(), "{bad}");
        }
    }
}

package doctor

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"os"
	"reflect"
	"slices"
	"strings"
	"unicode/utf8"
)

func obj(v any) object                  { m, _ := v.(object); return m }
func str(v any) string                  { s, _ := v.(string); return s }
func arr(v any) []any                   { a, _ := v.([]any); return a }
func has(m object, k string) bool       { _, ok := m[k]; return ok }
func hasString(m object, k string) bool { _, ok := m[k].(string); return ok }
func nonblank(v any) bool               { return strings.TrimSpace(str(v)) != "" }
func integer(v any) bool {
	n, ok := v.(float64)
	return ok && math.Trunc(n) == n && math.Abs(n) <= 9007199254740991
}

// Token decoding preserves duplicate-key detection before JSON materialization.
func decode(data []byte, plan bool) (any, error) {
	if !utf8.Valid(data) {
		return nil, errProtocol
	}
	d := json.NewDecoder(bytes.NewReader(data))
	var value func(int) (any, error)
	value = func(depth int) (any, error) {
		if depth > 48 {
			return nil, errProtocol
		}
		tok, err := d.Token()
		if err != nil {
			return nil, errProtocol
		}
		switch x := tok.(type) {
		case json.Delim:
			if x == '{' {
				m := object{}
				for d.More() {
					key, e := d.Token()
					k, ok := key.(string)
					if e != nil || !ok || has(m, k) || (plan && (k == "constructor" || k == "prototype" || k == "__proto__")) {
						return nil, errProtocol
					}
					m[k], e = value(depth + 1)
					if e != nil {
						return nil, e
					}
				}
				if end, e := d.Token(); e != nil || end != json.Delim('}') {
					return nil, errProtocol
				}
				return m, nil
			}
			if x == '[' {
				a := []any{}
				for d.More() {
					v, e := value(depth + 1)
					if e != nil {
						return nil, e
					}
					a = append(a, v)
				}
				if end, e := d.Token(); e != nil || end != json.Delim(']') {
					return nil, errProtocol
				}
				return a, nil
			}
			return nil, errProtocol
		case float64:
			if plan && math.Abs(x) > 9007199254740991 {
				return nil, errProtocol
			}
		}
		return tok, nil
	}
	v, e := value(0)
	if _, end := d.Token(); e != nil || end != io.EOF {
		return nil, errProtocol
	}
	return v, nil
}

type testCase struct {
	name         string
	args, expect object
}

func loadPlan(path string, allow []string) ([]testCase, error) {
	if path == "" && len(allow) == 0 {
		return nil, nil
	}
	if path == "" || len(allow) == 0 || strings.HasPrefix(path, "//") || strings.HasPrefix(path, `\\`) {
		return nil, errUsage
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 65536 {
		return nil, errUsage
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, errUsage
	}
	defer f.Close()
	if actual, e := f.Stat(); e != nil || !os.SameFile(info, actual) {
		return nil, errUsage
	}
	data, err := io.ReadAll(io.LimitReader(f, 65537))
	if err != nil || len(data) > 65536 {
		return nil, errUsage
	}
	root, err := decode(data, true)
	raw := arr(obj(root)["cases"])
	if err != nil || len(obj(root)) != 1 || len(raw) < 1 || len(raw) > 20 {
		return nil, errUsage
	}
	seen := map[string]bool{}
	var plan []testCase
	for _, v := range raw {
		c := obj(v)
		name := str(c["tool"])
		args := obj(c["arguments"])
		expect := obj(c["expect"])
		if len(c) != 3 || !toolName.MatchString(name) || args == nil || len(expect) == 0 || !slices.Contains(allow, name) {
			return nil, errUsage
		}
		for k, x := range expect {
			if !(k == "textIncludes" && nonblank(x) || k == "structuredContent" && len(obj(x)) > 0) {
				return nil, errUsage
			}
		}
		seen[name] = true
		plan = append(plan, testCase{name, args, expect})
	}
	if len(seen) != len(allow) {
		return nil, errUsage
	}
	return plan, nil
}

func schemaTypes(v any) []any {
	if _, ok := v.(string); ok {
		return []any{v}
	}
	return arr(v)
}

func validSchema(v any, nested bool) bool {
	if _, ok := v.(bool); nested && ok {
		return true
	}
	m := obj(v)
	if m == nil {
		return false
	}
	for k, x := range m {
		switch k {
		case "type", "required":
			list := arr(x)
			if k == "type" {
				list = schemaTypes(x)
				if len(list) == 0 {
					return false
				}
			}
			seen := map[string]bool{}
			if list == nil {
				return false
			}
			for _, n := range list {
				t, ok := n.(string)
				if !ok || seen[t] || k == "type" && !slices.Contains([]string{"integer", "number", "array", "object", "string", "boolean", "null"}, t) {
					return false
				}
				if k == "required" && m["additionalProperties"] == false && !has(m, "patternProperties") && !has(obj(m["properties"]), t) {
					return false
				}
				seen[t] = true
			}
		case "additionalProperties", "items", "contains", "not", "if", "then", "else", "propertyNames", "unevaluatedProperties":
			if !validSchema(x, true) {
				return false
			}
		case "properties", "patternProperties", "$defs", "definitions", "dependentSchemas":
			if obj(x) == nil {
				return false
			}
			for _, child := range obj(x) {
				if !validSchema(child, true) {
					return false
				}
			}
		case "allOf", "anyOf", "oneOf", "prefixItems":
			if len(arr(x)) == 0 {
				return false
			}
			for _, child := range arr(x) {
				if !validSchema(child, true) {
					return false
				}
			}
		case "title", "description", "$ref", "pattern", "format":
			if !hasString(m, k) {
				return false
			}
		case "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum":
			if _, ok := x.(float64); !ok {
				return false
			}
		case "minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties":
			if !integer(x) || x.(float64) < 0 {
				return false
			}
		case "enum":
			if len(arr(x)) == 0 {
				return false
			}
		}
	}
	return true
}

// Functional testing uses a closed subset. It never evaluates server-supplied
// regular expressions or follows references.
func accepts(schema, v any) bool {
	if b, ok := schema.(bool); ok {
		return b
	}
	m := obj(schema)
	if m == nil {
		return false
	}
	for k := range m {
		switch k {
		case "$schema", "$id", "title", "description", "default", "examples", "type", "properties", "required", "additionalProperties", "enum", "const", "items", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties":
		default:
			return false
		}
	}
	if has(m, "const") && !reflect.DeepEqual(v, m["const"]) {
		return false
	}
	if has(m, "enum") && !slices.ContainsFunc(arr(m["enum"]), func(x any) bool { return reflect.DeepEqual(v, x) }) {
		return false
	}
	kind, unit, size := "null", "", 0
	switch x := v.(type) {
	case object:
		kind, unit, size = "object", "Properties", len(x)
		for _, name := range arr(m["required"]) {
			if !has(x, str(name)) {
				return false
			}
		}
		for k, child := range x {
			rule, ok := obj(m["properties"])[k]
			if !ok {
				rule, ok = m["additionalProperties"]
			}
			if ok && !accepts(rule, child) {
				return false
			}
		}
	case []any:
		kind, unit, size = "array", "Items", len(x)
		if has(m, "items") {
			for _, child := range x {
				if !accepts(m["items"], child) {
					return false
				}
			}
		}
	case string:
		kind, unit, size = "string", "Length", utf8.RuneCountInString(x)
	case float64:
		kind = "number"
		if n, ok := m["minimum"].(float64); ok && x < n {
			return false
		}
		if n, ok := m["maximum"].(float64); ok && x > n {
			return false
		}
		if n, ok := m["exclusiveMinimum"].(float64); ok && x <= n {
			return false
		}
		if n, ok := m["exclusiveMaximum"].(float64); ok && x >= n {
			return false
		}
	case bool:
		kind = "boolean"
	}
	if unit != "" {
		if n, ok := m["min"+unit].(float64); ok && float64(size) < n {
			return false
		}
		if n, ok := m["max"+unit].(float64); ok && float64(size) > n {
			return false
		}
	}
	return !has(m, "type") || slices.ContainsFunc(schemaTypes(m["type"]), func(t any) bool { return t == kind || t == "integer" && integer(v) })
}

func validPart(part object) bool {
	switch str(part["type"]) {
	case "text":
		return hasString(part, "text")
	case "image", "audio":
		return hasString(part, "data") && hasString(part, "mimeType")
	case "resource_link":
		return hasString(part, "name") && hasString(part, "uri")
	case "resource":
		resource := obj(part["resource"])
		return hasString(resource, "uri") && (hasString(resource, "text") || hasString(resource, "blob"))
	}
	return false
}

func matches(result, expect object, current bool) bool {
	if !current && has(result, "structuredContent") && obj(result["structuredContent"]) == nil {
		return false
	}
	if arr(result["content"]) == nil || has(result, "error") || has(result, "isError") && result["isError"] != false || has(result, "resultType") && result["resultType"] != "complete" {
		return false
	}
	found := !has(expect, "textIncludes")
	for _, raw := range arr(result["content"]) {
		part := obj(raw)
		if !validPart(part) {
			return false
		}
		if part["type"] == "text" {
			if strings.Contains(str(part["text"]), str(expect["textIncludes"])) {
				found = true
			}
		}
	}
	return found && (!has(expect, "structuredContent") || reflect.DeepEqual(result["structuredContent"], expect["structuredContent"]))
}

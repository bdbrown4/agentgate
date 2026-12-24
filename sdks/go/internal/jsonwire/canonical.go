// Package jsonwire normalizes JSON for identity binding and Doctor fingerprints.
package jsonwire

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode/utf16"
)

// Stable serializes a JSON-compatible value with sorted UTF-16 property names.
func Stable(v any) (string, error) {
	encoded, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	var decoded any
	if err = json.Unmarshal(encoded, &decoded); err != nil {
		return "", err
	}
	return Canonical(decoded, "data", func(string, string) string { return "data" }), nil
}
func ordinal(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}
func quote(s string) string {
	var out strings.Builder
	out.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"', '\\':
			out.WriteByte('\\')
			out.WriteRune(r)
		case '\n':
			out.WriteString(`\n`)
		case '\t':
			out.WriteString(`\t`)
		case '\r':
			out.WriteString(`\r`)
		case '\f':
			out.WriteString(`\f`)
		case '\b':
			out.WriteString(`\b`)
		default:
			if r < 32 {
				fmt.Fprintf(&out, `\u%04x`, r)
			} else {
				out.WriteRune(r)
			}
		}
	}
	out.WriteByte('"')
	return out.String()
}

// inputs come from bounded, validated JSON decoding; schema keyword sets are
// unordered, whereas arrays inside const and prefixItems preserve order.
func Canonical(v any, kind string, contractContext func(string, string) string) string {
	switch value := v.(type) {
	case string:
		return quote(value)
	case map[string]any:
		parts := make([]string, 0, len(value))
		for _, key := range slices.SortedFunc(maps.Keys(value), ordinal) {
			parts = append(parts, quote(key)+":"+Canonical(value[key], contractContext(kind, key), contractContext))
		}
		return "{" + strings.Join(parts, ",") + "}"
	case []any:
		child := "data"
		if kind == "schema" || kind == "schemas" {
			child = "schema"
		}
		parts := make([]string, len(value))
		for i, item := range value {
			parts[i] = Canonical(item, child, contractContext)
		}
		if kind == "schemas" || kind == "values" {
			slices.SortFunc(parts, ordinal)
		}
		return "[" + strings.Join(parts, ",") + "]"
	case float64:
		if value == 0 {
			return "0"
		}
	}
	raw, _ := json.Marshal(v)
	return string(raw)
}

// ContractContext selects JSON Schema sets for contract comparison.
func ContractContext(parent, key string) string {
	switch parent {
	case "map":
		return "schema"
	case "dependentRequired":
		return "values"
	case "schema":
		switch key {
		case "properties", "patternProperties", "$defs", "definitions", "dependentSchemas":
			return "map"
		case "dependentRequired":
			return key
		case "allOf", "anyOf", "oneOf":
			return "schemas"
		case "required", "type", "enum":
			return "values"
		case "additionalProperties", "unevaluatedProperties", "propertyNames", "items", "prefixItems",
			"additionalItems", "unevaluatedItems", "contains", "not", "if", "then", "else", "contentSchema":
			return "schema"
		}
	}
	return "data"
}

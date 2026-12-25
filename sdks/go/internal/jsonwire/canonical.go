// Package jsonwire normalizes JSON for identity binding and Doctor fingerprints.
package jsonwire

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
)

// Stable serializes a JSON-compatible value with sorted UTF-16 property names.
func Stable(v any) (string, error) { return stable(v, false) }

// StableApproval excludes all integers outside the interoperable range,
// including exact powers of two. A reviewer must see exactly what executes.
func StableApproval(v any) (string, error) { return stable(v, true) }

func stable(v any, safe bool) (string, error) {
	encoded, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	var decoded any
	dec := json.NewDecoder(bytes.NewReader(encoded))
	dec.UseNumber()
	if err = dec.Decode(&decoded); err != nil {
		return "", err
	}
	if decoded, err = normalize(decoded, safe); err != nil {
		return "", err
	}
	return Canonical(decoded, "data", func(string, string) string { return "data" }), nil
}

// Normalize converts parsed JSON numbers to the gateway's ordinary float64
// representation. Reject integer digit loss instead of hashing or dispatching
// a different value. Inputs must be new values decoded with UseNumber.
func Normalize(v any) (any, error) { return normalize(v, false) }
func normalize(v any, safe bool) (any, error) {
	switch value := v.(type) {
	case json.Number:
		f, err := value.Float64()
		if err != nil {
			return nil, err
		}
		if math.Abs(f) >= 1<<53 {
			raw := value.String()
			if safe || (!strings.ContainsAny(raw, ".eE") && strconv.FormatFloat(f, 'f', -1, 64) != raw) {
				return nil, errors.New("integer outside the interoperable JSON range")
			}
		}
		return f, nil
	case map[string]any:
		for k, element := range value {
			item, err := normalize(element, safe)
			if err != nil {
				return nil, err
			}
			value[k] = item
		}
	case []any:
		for k, element := range value {
			item, err := normalize(element, safe)
			if err != nil {
				return nil, err
			}
			value[k] = item
		}
	}
	return v, nil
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

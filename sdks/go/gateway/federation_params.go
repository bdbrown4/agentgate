package gateway

import (
	"encoding/base64"
	"math"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/net/http/httpguts"
)

type mcpParam struct {
	header string
	path   []string
	kind   string
}

// Compile MCP parameter annotations once, before exposing the tool. Only paths
// made of named properties can identify a single argument without ambiguity.
func mcpParams(schema Object) ([]mcpParam, error) {
	var fields []mcpParam
	names := map[string]bool{}
	var walk func(Object, []string, bool, int) error
	walk = func(s Object, path []string, eligible bool, depth int) error {
		if depth > 128 {
			return invalidFederation
		}
		if raw, exists := s["x-mcp-header"]; exists {
			name, kind := str(raw), str(s["type"])
			key := strings.ToLower(name)
			if !eligible || len(path) == 0 || !httpguts.ValidHeaderFieldName(name) || names[key] ||
				(kind != "string" && kind != "integer" && kind != "boolean") {
				return invalidFederation
			}
			names[key] = true
			fields = append(fields, mcpParam{header: "Mcp-Param-" + name, path: slices.Clone(path), kind: kind})
		}
		for key, v := range s {
			switch key {
			case "properties":
				for k, node := range obj(v) {
					if err := walk(obj(node), append(path, k), eligible, depth+1); err != nil {
						return err
					}
				}
			case "$defs", "definitions", "patternProperties", "dependentSchemas", "dependencies":
				for _, node := range obj(v) {
					if err := walk(obj(node), nil, false, depth+1); err != nil {
						return err
					}
				}
			case "items", "prefixItems", "additionalItems", "additionalProperties", "unevaluatedItems", "unevaluatedProperties", "contains", "propertyNames", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "contentSchema":
				if node := obj(v); node != nil {
					if err := walk(node, nil, false, depth+1); err != nil {
						return err
					}
				}
				for _, node := range list(v) {
					if err := walk(obj(node), nil, false, depth+1); err != nil {
						return err
					}
				}
			}
		}
		return nil
	}
	if err := walk(schema, nil, true, 0); err != nil {
		return nil, err
	}
	return fields, nil
}

// Encoded words preserve edge spaces, non-ASCII and literal sentinel values.
func mcpFieldValue(s string) string {
	if strings.HasPrefix(s, " ") || strings.HasSuffix(s, " ") ||
		strings.HasPrefix(s, "=?base64?") && strings.HasSuffix(s, "?=") ||
		strings.IndexFunc(s, func(r rune) bool { return r < 0x20 || r > 0x7e }) >= 0 {
		return "=?base64?" + base64.StdEncoding.EncodeToString([]byte(s)) + "?="
	}
	return s
}

func (p mcpParam) write(headers map[string]string, args Object) error {
	var value any = args
	for _, key := range p.path {
		v, ok := obj(value)[key]
		if !ok {
			return nil
		}
		value = v
	}
	switch p.kind {
	case "string":
		v, ok := value.(string)
		if !ok {
			return invalidFederation
		}
		headers[p.header] = mcpFieldValue(v)
	case "boolean":
		v, ok := value.(bool)
		if !ok {
			return invalidFederation
		}
		headers[p.header] = strconv.FormatBool(v)
	case "integer":
		v, ok := numeric(value)
		if !ok || math.Abs(v) >= 1<<53 || math.Trunc(v) != v {
			return invalidFederation
		}
		headers[p.header] = strconv.FormatInt(int64(v), 10)
	default:
		return invalidFederation
	}
	return nil
}

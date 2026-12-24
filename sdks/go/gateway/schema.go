package gateway

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type projection func(any) any

const marker = "x-agentgate-compact"

var unsupported = strings.Fields("not if then else dependentRequired dependentSchemas dependencies minProperties maxProperties propertyNames patternProperties unevaluatedProperties additionalItems prefixItems contains minContains maxContains unevaluatedItems multipleOf $dynamicRef $recursiveRef")

func has(o Object, keys ...string) bool {
	for _, k := range keys {
		if _, ok := o[k]; ok {
			return true
		}
	}
	return false
}
func numeric(v any) (float64, bool) {
	switch x := v.(type) {
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case float64:
		return x, true
	}
	return 0, false
}
func validFormat(s, key string) bool {
	switch key {
	case "byte":
		v, e := base64.StdEncoding.Strict().DecodeString(s)
		return e == nil && base64.StdEncoding.EncodeToString(v) == s
	case "date":
		_, e := time.Parse("2006-01-02", s)
		return e == nil
	case "time":
		return validFormat("2000-01-01T"+s, "date-time")
	case "date-time":
		_, e := time.Parse(time.RFC3339, strings.ToUpper(s))
		return e == nil && !strings.Contains(s, ",")
	case "ipv4", "ipv6":
		v, e := netip.ParseAddr(s)
		return e == nil && v.Zone() == "" && v.Is4() == (key == "ipv4")
	case "uuid":
		matched, _ := regexp.MatchString(`(?i)^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[a-f0-9]{12}$`, s)
		return matched
	case "hostname":
		if len(s) > 253 {
			return false
		}
		for _, p := range strings.Split(s, ".") {
			ok, _ := regexp.MatchString(`(?i)^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`, p)
			if !ok {
				return false
			}
		}
		return true
	case "email":
		local, domain, ok := strings.Cut(s, "@")
		if !ok || len(s) > 254 || len(local) > 64 || strings.Contains(local, "..") || strings.HasPrefix(local, ".") || strings.HasSuffix(local, ".") {
			return false
		}
		matched, _ := regexp.MatchString("^[a-zA-Z0-9!#$%&'*+/=?^_`{|}~.-]+$", local)
		return matched && validFormat(domain, "hostname")
	case "url", "uri", "uri-reference":
		u, err := url.Parse(s)
		if err != nil || strings.ContainsAny(s, " \r\n\t\\") {
			return false
		}
		if u.Scheme == "http" || u.Scheme == "https" {
			return u.Hostname() != ""
		}
		return key == "uri-reference" || key == "uri" && u.Scheme != ""
	}
	return true
}

var errInvalid = errors.New("invalid or unsupported schema")

type mismatch string

func (e mismatch) Error() string { return string(e) }

// Validate applies the gateway schema subset with bounded work, local-only
// references and Go's linear-time pattern matching. JSON values use encoding/json shapes.
func Validate(schema Object, value any, output bool) error {
	remaining, budget := 50000, 8000000
	if output {
		remaining = 500000
	}
	if schema == nil {
		return errInvalid
	}
	root := clone(schema)
	if root == nil {
		return errInvalid
	}
	patterns := map[string]*regexp.Regexp{}
	var visit func(any, any, int, string) error
	visit = func(node, data any, depth int, path string) error {
		remaining--
		if depth > 64 || remaining < 0 {
			return errors.New("schema validation exceeds the work limit")
		}
		fail := func(what string) error { return mismatch(path + ": " + what) }
		if ok, b := node.(bool); b {
			if ok {
				return nil
			}
			return fail("not permitted")
		}
		s := obj(node)
		if s == nil || has(s, unsupported...) {
			return errInvalid
		}
		if ref, set := s["$ref"]; set {
			raw := str(ref)
			if !strings.HasPrefix(raw, "#") {
				return errInvalid
			}
			pointer, err := url.PathUnescape(raw[1:])
			if err != nil || pointer != "" && !strings.HasPrefix(pointer, "/") {
				return errInvalid
			}
			var cursor any = root
			for _, key := range strings.Split(pointer, "/")[1:] {
				key = strings.ReplaceAll(strings.ReplaceAll(key, "~1", "/"), "~0", "~")
				if a, ok := cursor.([]any); ok {
					idx, e := strconv.Atoi(key)
					if e != nil || idx < 0 || idx >= len(a) {
						return errInvalid
					}
					cursor = a[idx]
				} else {
					cursor = obj(cursor)[key]
				}
			}
			if err := visit(cursor, data, depth+1, path); err != nil {
				return err
			}
		}
		for _, k := range []string{"anyOf", "oneOf", "allOf"} {
			if !has(s, k) {
				continue
			}
			a := list(s[k])
			if len(a) == 0 {
				return errInvalid
			}
			n := 0
			for _, v := range a {
				err := visit(v, data, depth+1, path)
				if err == nil {
					n++
				} else if _, ok := err.(mismatch); !ok {
					return err
				}
			}
			if n == 0 || k == "oneOf" && n != 1 || k == "allOf" && n != len(a) {
				return fail(k)
			}
		}
		number, isNumber := numeric(data)
		if t, set := s["type"]; set {
			types := asStrings(t)
			if x, ok := t.(string); ok {
				types = []string{x}
			}
			matched := false
			for _, typ := range types {
				var ok bool
				switch typ {
				case "number":
					ok = isNumber
				case "integer":
					ok = isNumber && number == float64(int64(number))
				case "null":
					ok = data == nil
				case "object":
					_, ok = data.(Object)
				case "array":
					_, ok = data.([]any)
				case "string":
					_, ok = data.(string)
				case "boolean":
					_, ok = data.(bool)
				default:
					return errInvalid
				}
				matched = matched || ok
			}
			if !matched {
				return fail("expected " + strings.Join(types, " or "))
			}
		}
		if v, set := s["const"]; set && string(jsonBytes(v)) != string(jsonBytes(data)) {
			return fail("unexpected value")
		}
		if v, set := s["enum"]; set {
			match := false
			for _, item := range list(v) {
				if string(jsonBytes(item)) == string(jsonBytes(data)) {
					match = true
					break
				}
			}
			if !match {
				return fail("outside enum")
			}
		}
		if isNumber {
			for _, key := range []string{"minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"} {
				if !has(s, key) {
					continue
				}
				x, ok := numeric(s[key])
				if !ok {
					return errInvalid
				}
				if key == "minimum" && number < x || key == "maximum" && number > x || key == "exclusiveMinimum" && number <= x || key == "exclusiveMaximum" && number >= x {
					return fail(key)
				}
			}
		}
		bounds := func(n int, suffix string) error {
			min, ok := numeric(s["min"+suffix])
			if ok && float64(n) < min {
				return fail("too short")
			}
			max, ok := numeric(s["max"+suffix])
			if ok && float64(n) > max {
				return fail("too long")
			}
			return nil
		}
		switch v := data.(type) {
		case Object:
			for _, key := range asStrings(s["required"]) {
				if !has(v, key) {
					return mismatch(path + "." + key + ": required")
				}
			}
			props := obj(s["properties"])
			for key, item := range v {
				child, ok := props[key]
				if !ok {
					child, ok = s["additionalProperties"]
					if !ok {
						continue
					}
				}
				if err := visit(child, item, depth+1, path+"."+key); err != nil {
					return err
				}
			}
		case []any:
			if e := bounds(len(v), "Items"); e != nil {
				return e
			}
			seen := map[string]bool{}
			for i, item := range v {
				if s["uniqueItems"] == true {
					key := string(jsonBytes(item))
					if seen[key] {
						return fail("duplicate items")
					}
					seen[key] = true
				}
				if child, ok := s["items"]; ok {
					if e := visit(child, item, depth+1, fmt.Sprintf("%s[%d]", path, i)); e != nil {
						return e
					}
				}
			}
		case string:
			size := utf8.RuneCountInString(v)
			if e := bounds(size, "Length"); e != nil {
				return e
			}
			if x, present := s["pattern"]; present {
				p, ok := x.(string)
				budget -= (size + 1) * (len(p) + 1)
				if !ok || size > 4096 || len(p) > 512 || budget < 0 {
					return errInvalid
				}
				reg := patterns[p]
				if reg == nil {
					var err error
					reg, err = regexp.Compile(p)
					if err != nil {
						return errInvalid
					}
					patterns[p] = reg
				}
				if !reg.MatchString(v) {
					return fail("pattern mismatch")
				}
			}
			if fmt, set := s["format"]; set && !validFormat(v, str(fmt)) {
				return fail("invalid format")
			}
		}
		return nil
	}
	return visit(root, value, 0, "$")
}

func compact(info Object) (projection, error) {
	root := obj(info["outputSchema"])
	if root == nil {
		return nil, nil
	}
	reference := false
	var walk func(Object, bool, int) (Object, projection, bool, error)
	walk = func(n Object, named bool, depth int) (Object, projection, bool, error) {
		if n == nil {
			return nil, nil, false, nil
		}
		if depth > 64 {
			return nil, nil, false, errInvalid
		}
		if has(n, "$ref", "$dynamicRef", "$id", "$anchor", "$dynamicAnchor", "$recursiveRef", "$recursiveAnchor") {
			reference = true
		}
		omit := has(n, marker)
		if omit && (!named || n[marker] != "omit") {
			return nil, nil, false, errInvalid
		}
		delete(n, marker)
		for _, key := range strings.Fields("$defs definitions patternProperties dependentSchemas dependencies allOf oneOf anyOf prefixItems additionalProperties if then else not additionalItems contains unevaluatedProperties unevaluatedItems propertyNames contentSchema") {
			if v, ok := n[key]; ok && strings.Contains(string(jsonBytes(v)), `"x-agentgate-compact"`) {
				return nil, nil, false, errInvalid
			}
		}
		changes := map[string]projection{}
		drop := map[string]bool{}
		small := clone(n)
		props := obj(small["properties"])
		for k, v := range obj(n["properties"]) {
			reduced, plan, remove, err := walk(obj(v), true, depth+1)
			if err != nil {
				return nil, nil, false, err
			}
			if remove {
				drop[k] = true
				if n["additionalProperties"] == false {
					delete(props, k)
				} else {
					props[k] = false
				}
			} else if plan != nil {
				changes[k] = plan
				props[k] = reduced
			}
		}
		reduced, items, _, err := walk(obj(n["items"]), false, depth+1)
		if err != nil {
			return nil, nil, false, err
		}
		if omit {
			return nil, nil, true, nil
		}
		changed := len(changes)+len(drop) > 0
		if items == nil && !changed {
			return nil, nil, false, nil
		}
		if changed && items != nil || has(n, unsupported...) || has(n, "oneOf", "allOf", "anyOf", "enum", "const") {
			return nil, nil, false, errInvalid
		}
		kind := "object"
		if items != nil {
			kind = "array"
		}
		if typ, ok := n["type"]; ok {
			types := asStrings(typ)
			if str(typ) != "" {
				types = []string{str(typ)}
			}
			if !slices.Contains(types, kind) {
				return nil, nil, false, errInvalid
			}
			for _, t := range types {
				if t != kind && t != "null" {
					return nil, nil, false, errInvalid
				}
			}
		}
		for _, k := range []string{"default", "example", "examples"} {
			delete(small, k)
		}
		if items != nil {
			small["items"] = reduced
			delete(small, "uniqueItems")
			return small, func(v any) any {
				a, ok := v.([]any)
				if !ok {
					return v
				}
				out := make([]any, len(a))
				for i, it := range a {
					out[i] = items(it)
				}
				return out
			}, false, nil
		}
		if has(n, "required") {
			keys := []string{}
			for _, k := range asStrings(n["required"]) {
				if !drop[k] {
					keys = append(keys, k)
				}
			}
			small["required"] = keys
		}
		return small, func(v any) any {
			data := obj(v)
			if data == nil {
				return v
			}
			out := Object{}
			for k, val := range data {
				if drop[k] {
					continue
				}
				if fn := changes[k]; fn != nil {
					val = fn(val)
				}
				out[k] = val
			}
			return out
		}, false, nil
	}
	small, plan, _, err := walk(root, false, 0)
	if err != nil || plan == nil {
		return nil, err
	}
	input := obj(info["inputSchema"])
	props := obj(input["properties"])
	if reference || root["type"] != "object" || input["type"] != "object" || has(props, "responseMode") || slices.Contains(asStrings(input["required"]), "responseMode") || has(input, unsupported...) || has(input, "$ref", "allOf", "anyOf", "oneOf", "const", "enum") {
		return nil, errors.New("ambiguous automatic compact schema")
	}
	if props == nil {
		props = Object{}
		input["properties"] = props
	}
	props["responseMode"] = Object{"type": "string", "enum": []string{"full", "compact"}, "default": "full", "description": "Choose compact to omit optional detail. Full is the default."}
	info["description"] = strings.TrimSpace(strings.TrimSpace(str(info["description"])) + ` Use responseMode: "compact" for a smaller result. Omit it for the full result.`)
	info["outputSchema"] = Object{"type": "object", "anyOf": []Object{root, small}}
	return plan, nil
}

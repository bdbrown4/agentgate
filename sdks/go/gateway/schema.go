package gateway

import (
	"encoding/base64"
	"errors"
	"fmt"
	"math"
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

var schemaTime = regexp.MustCompile(`^(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$`)
var schemaHost = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
var schemaUUID = regexp.MustCompile(`(?i)^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[a-f0-9]{12}$`)
var schemaEmailLocal = regexp.MustCompile("^[a-zA-Z0-9!#$%&'*+/=?^_`{|}~.-]+$")
var schemaSpace = regexp.MustCompile(`[\x00-\x20\\\x7f\x{feff}\x{2028}\x{2029}\p{Zs}]`)
var schemaSpecial = regexp.MustCompile(`(?i)^(https?|wss?|ftp):/*`)
var schemaWeb = regexp.MustCompile(`(?i)^https?://`)
var schemaNumericHost = regexp.MustCompile(`(?:^|\.)[0-9]+\.?$`)
var badPointer = regexp.MustCompile(`~(?:[^01]|$)`)

func validURI(s, key string) bool {
	if schemaSpace.MatchString(s) || key == "url" && !schemaWeb.MatchString(s) {
		return false
	}
	// Check all percent escapes, including the query (which url.Parse leaves raw).
	if _, err := url.PathUnescape(s); err != nil {
		return false
	}
	text := schemaSpecial.ReplaceAllString(s, "$1://")
	u, err := url.Parse(text)
	if err != nil {
		return key == "uri-reference" && strings.HasPrefix(text, ":")
	}
	if key == "uri" && u.Scheme == "" {
		return false
	}
	if schemaSpecial.MatchString(text) || strings.HasPrefix(text, "//") {
		if u.Hostname() == "" {
			return false
		}
		if port := u.Port(); port != "" {
			if _, e := strconv.ParseUint(port, 10, 16); e != nil {
				return false
			}
		}
		if host := u.Hostname(); schemaNumericHost.MatchString(host) && !strings.Contains(host, ":") {
			labels := strings.Split(strings.TrimSuffix(host, "."), ".")
			if len(labels) > 4 {
				return false
			}
			for i, label := range labels {
				bits := 8
				if i+1 == len(labels) {
					bits = (5 - len(labels)) * 8
				}
				if _, e := strconv.ParseUint(label, 0, bits); e != nil || strings.Contains(label, "_") {
					return false
				}
			}
		}
		if strings.Contains(u.Host, "[") {
			return validFormat(u.Hostname(), "ipv6")
		}
		return true
	}
	return key == "uri-reference" || key == "uri" && u.Scheme != ""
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
		return schemaTime.MatchString(s)
	case "date-time":
		return len(s) > 10 && (s[10] == 'T' || s[10] == 't') && validFormat(s[:10], "date") && validFormat(s[11:], "time")
	case "ipv4", "ipv6":
		v, e := netip.ParseAddr(s)
		return e == nil && v.Zone() == "" && v.Is4() == (key == "ipv4")
	case "uuid":
		return schemaUUID.MatchString(s)
	case "hostname":
		if len(s) > 253 {
			return false
		}
		for _, p := range strings.Split(s, ".") {
			if !schemaHost.MatchString(p) {
				return false
			}
		}
		return true
	case "email":
		local, domain, ok := strings.Cut(s, "@")
		if !ok || len(s) > 254 || len(local) > 64 || strings.Contains(local, "..") || strings.HasPrefix(local, ".") || strings.HasSuffix(local, ".") {
			return false
		}
		return schemaEmailLocal.MatchString(local) && validFormat(domain, "hostname")
	case "url", "uri", "uri-reference":
		return validURI(s, key)
	}
	return true
}

var errWorkLimit = errors.New("schema validation exceeds the work limit")
var errInvalid = errors.New("invalid or unsupported schema")

// Keep paths as references during validation. In particular, a large object
// key must not be copied for every array item or unsuccessful anyOf branch.
type schemaPath struct {
	parent *schemaPath
	key    string
	item   int // index + 1 for array items, 0 for named properties
}

func (p *schemaPath) write(s *strings.Builder) {
	if p == nil {
		s.WriteByte('$')
		return
	}
	p.parent.write(s)
	if p.item > 0 {
		fmt.Fprintf(s, "[%d]", p.item-1)
	} else {
		s.WriteByte('.')
		s.WriteString(p.key)
	}
}

type mismatch struct {
	path    *schemaPath
	message string
}

func (e mismatch) Error() string {
	var s strings.Builder
	e.path.write(&s)
	s.WriteString(": ")
	s.WriteString(e.message)
	return s.String()
}

// Validate applies the gateway schema subset with bounded work, local-only
// references and Unicode schema patterns. JSON values use encoding/json shapes.
func Validate(schema Object, value any, output bool) error {
	return ValidateWithOptions(schema, value, output, false)
}

// ValidateWithOptions optionally treats unknown string formats as schema errors.
// Output controls the separate result work budget and does not change coercion.
func ValidateWithOptions(schema Object, value any, output, strictFormats bool) error {
	remaining, budget := 50000, 4000000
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
	patterns := map[string]schemaPattern{}
	sourceBudget := 32768
	charge := func(depth int) error {
		remaining--
		if depth > 64 {
			return errInvalid
		}
		if remaining < 0 {
			return errWorkLimit
		}
		return nil
	}
	var equal func(any, any, int) (bool, error)
	equal = func(a, b any, depth int) (bool, error) {
		if err := charge(depth); err != nil {
			return false, err
		}
		switch left := a.(type) {
		case Object:
			right, ok := b.(Object)
			if !ok || len(left) != len(right) {
				return false, nil
			}
			for k, v := range left {
				other, ok := right[k]
				if !ok {
					return false, nil
				}
				if matches, err := equal(v, other, depth+1); !matches || err != nil {
					return false, err
				}
			}
			return true, nil
		case []any:
			right, ok := b.([]any)
			if !ok || len(left) != len(right) {
				return false, nil
			}
			for i, v := range left {
				if matches, err := equal(v, right[i], depth+1); !matches || err != nil {
					return false, err
				}
			}
			return true, nil
		case nil, bool, string:
			return a == b, nil
		default:
			x, ok := numeric(a)
			y, other := numeric(b)
			return ok && other && x == y, nil
		}
	}
	var chargeTree func(any, int) error
	chargeTree = func(value any, depth int) error {
		if err := charge(depth); err != nil {
			return err
		}
		switch container := value.(type) {
		case Object:
			for _, v := range container {
				if err := chargeTree(v, depth+1); err != nil {
					return err
				}
			}
		case []any:
			for _, v := range container {
				if err := chargeTree(v, depth+1); err != nil {
					return err
				}
			}
		}
		return nil
	}
	var visit func(any, any, int, *schemaPath) error
	visit = func(node, data any, depth int, path *schemaPath) error {
		if err := charge(depth); err != nil {
			return err
		}
		fail := func(what string) error { return mismatch{path, what} }
		if ok, b := node.(bool); b {
			if ok {
				return nil
			}
			return fail("not allowed")
		}
		s := obj(node)
		if s == nil {
			return errInvalid
		}
		for _, key := range []string{"minItems", "maxItems", "minLength", "maxLength"} {
			if raw, present := s[key]; present {
				if n, ok := numeric(raw); !ok || n < 0 || n != math.Trunc(n) {
					return errInvalid
				}
			}
		}
		if raw, present := s["required"]; present {
			names, ok := raw.([]any)
			if !ok {
				return errInvalid
			}
			for _, name := range names {
				if _, ok := name.(string); !ok {
					return errInvalid
				}
			}
		}
		number, isNumber := numeric(data)
		if t, set := s["type"]; set {
			types := asStrings(t)
			if x, ok := t.(string); ok {
				types = []string{x}
			}
			if len(types) == 0 {
				return errInvalid
			}
			matched := false
			for _, typ := range types {
				var ok bool
				switch typ {
				case "number":
					ok = isNumber
				case "integer":
					ok = isNumber && math.Trunc(number) == number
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
		if has(s, unsupported...) {
			return errInvalid
		}
		for _, key := range []string{"exclusiveMinimum", "exclusiveMaximum"} {
			if v, ok := s[key]; ok {
				x, valid := numeric(v)
				if !valid {
					return errInvalid
				}
				if isNumber && (key == "exclusiveMinimum" && number <= x || key == "exclusiveMaximum" && number >= x) {
					return fail(key)
				}
			}
		}
		if ref, set := s["$ref"]; set {
			raw := str(ref)
			if !strings.HasPrefix(raw, "#") {
				return errInvalid
			}
			pointer, err := url.PathUnescape(raw[1:])
			if err != nil || !utf8.ValidString(pointer) || badPointer.MatchString(pointer) || pointer != "" && !strings.HasPrefix(pointer, "/") {
				return errInvalid
			}
			var cursor any = root
			for _, key := range strings.Split(pointer, "/")[1:] {
				key = strings.ReplaceAll(strings.ReplaceAll(key, "~1", "/"), "~0", "~")
				if a, ok := cursor.([]any); ok {
					idx, e := strconv.Atoi(key)
					if e != nil || strconv.Itoa(idx) != key || idx < 0 || idx >= len(a) {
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
		for _, k := range []string{"allOf", "anyOf", "oneOf"} {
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
				} else if _, ok := err.(mismatch); !ok || k == "allOf" {
					return err
				}
			}
			if n == 0 || k == "oneOf" && n != 1 || k == "allOf" && n != len(a) {
				return fail(k)
			}
		}
		if v, set := s["const"]; set {
			if same, err := equal(v, data, depth); err != nil {
				return err
			} else if !same {
				return fail("unexpected value")
			}
		}
		if v, set := s["enum"]; set {
			choices, ok := v.([]any)
			if !ok {
				return errInvalid
			}
			match := false
			for _, item := range choices {
				same, err := equal(item, data, depth)
				if err != nil {
					return err
				}
				if same {
					match = true
					break
				}
			}
			if !match {
				return fail("outside enum")
			}
		}
		if isNumber {
			for _, key := range []string{"minimum", "maximum"} {
				if !has(s, key) {
					continue
				}
				x, ok := numeric(s[key])
				if !ok {
					return errInvalid
				}
				if key == "minimum" && number < x || key == "maximum" && number > x {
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
					return mismatch{&schemaPath{parent: path, key: key}, "required"}
				}
			}
			props := obj(s["properties"])
			for key, item := range v {
				child, ok := props[key]
				if !ok {
					child, ok = s["additionalProperties"]
					if !ok || child == true {
						continue
					}
					if child == false {
						return mismatch{&schemaPath{parent: path, key: key}, "not allowed"}
					}
				}
				if err := visit(child, item, depth+1, &schemaPath{parent: path, key: key}); err != nil {
					return err
				}
			}
		case []any:
			if e := bounds(len(v), "Items"); e != nil {
				return e
			}
			if x, ok := s["uniqueItems"]; ok {
				if _, valid := x.(bool); !valid {
					return errInvalid
				}
			}
			seen := map[string]bool{}
			for i, item := range v {
				if s["uniqueItems"] == true {
					if e := chargeTree(item, depth+1); e != nil {
						return e
					}
					key, e := StableStringify(item)
					if e != nil {
						return errInvalid
					}
					if seen[key] {
						return fail("duplicate items")
					}
					seen[key] = true
				}
				if child, ok := s["items"]; ok {
					if e := visit(child, item, depth+1, &schemaPath{parent: path, item: i + 1}); e != nil {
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
				if !ok || size > 4096 || len(p) > 4*512 {
					return errInvalid
				}
				width, units := schemaUnits(p), schemaUnits(v)
				budget -= (width + 1) * (units + 1)
				if width > 512 || units > 4096 {
					return errInvalid
				}
				if budget < 0 {
					return errWorkLimit
				}
				reg, exists := patterns[p]
				if !exists {
					sourceBudget -= width + 1
					if sourceBudget < 0 {
						return errWorkLimit
					}
					var err error
					reg, err = compileSchemaPattern(p)
					if err != nil {
						return err
					}
					patterns[p] = reg
				}
				if !reg.matches(v) {
					return fail("pattern mismatch")
				}
			}
			if raw, set := s["format"]; set {
				fmt, ok := raw.(string)
				if !ok || strictFormats && !slices.Contains([]string{"password", "byte", "date", "time", "date-time", "email", "hostname", "ipv4", "ipv6", "uuid", "uri", "uri-reference", "url"}, fmt) {
					return errInvalid
				}
				if !validFormat(v, fmt) {
					return fail("invalid format")
				}
			}
		}
		return nil
	}
	return visit(root, value, 0, nil)
}

var compactOutputConstraints = strings.Fields("allOf anyOf oneOf prefixItems not if then else const enum dependencies dependentRequired dependentSchemas minProperties maxProperties patternProperties propertyNames unevaluatedProperties contains minContains maxContains additionalItems unevaluatedItems")
var compactInputConstraints = strings.Fields("$ref $dynamicRef $recursiveRef allOf anyOf oneOf not if const enum minProperties maxProperties patternProperties dependentSchemas dependentRequired dependencies propertyNames")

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
		// Only schema positions are significant. A literal in const or examples
		// can have the same property name as the opt-in marker.
		rejectMarker := func(v any) error {
			_, projection, drop, err := walk(obj(v), false, depth+1)
			if err != nil || drop || projection != nil {
				return errInvalid
			}
			return nil
		}
		for _, key := range []string{"$defs", "definitions", "patternProperties", "dependentSchemas", "dependencies"} {
			for _, child := range obj(n[key]) {
				if err := rejectMarker(child); err != nil {
					return nil, nil, false, err
				}
			}
		}
		for _, key := range []string{"allOf", "oneOf", "anyOf", "prefixItems", "items"} {
			for _, child := range list(n[key]) {
				if err := rejectMarker(child); err != nil {
					return nil, nil, false, err
				}
			}
		}
		for _, key := range []string{"additionalProperties", "if", "then", "else", "not", "additionalItems", "contains", "unevaluatedProperties", "unevaluatedItems", "propertyNames", "contentSchema"} {
			if child, ok := n[key]; ok {
				if err := rejectMarker(child); err != nil {
					return nil, nil, false, err
				}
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
		if changed && items != nil || has(n, compactOutputConstraints...) {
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
	if reference || root["type"] != "object" || input["type"] != "object" || has(props, "responseMode") || slices.Contains(asStrings(input["required"]), "responseMode") || has(input, compactInputConstraints...) {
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

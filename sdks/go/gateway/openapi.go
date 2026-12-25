package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"golang.org/x/net/http/httpguts"
)

// OpenAPIOperation is supplied to host policy callbacks at import time.
type OpenAPIOperation struct{ Method, Path, OperationID string }

// OpenAPIOptions applies a local policy to a reviewed document. Transport is a
// single-request RoundTripper. No browser cookies or agent tokens are added.
type OpenAPIOptions struct {
	BaseURL                         string
	ParseDocument                   func(string) (Object, error)
	Filter, Public, RequireApproval func(OpenAPIOperation) bool
	Name                            func(OpenAPIOperation) string
	Scopes                          func(OpenAPIOperation) []string
	Headers                         func(OpenAPIOperation) map[string]string
	IncludeSensitiveHeaders         bool
	AuthHeader                      string
	UpstreamAuth                    func(context.Context) (string, error)
	Transport                       http.RoundTripper
}

var openAPISlug = regexp.MustCompile(`[^A-Za-z0-9-]+`)
var badSegment = regexp.MustCompile(`[/\\\x00-\x1f\x7f]|%[a-fA-F0-9]{2}`)

type apiPath struct {
	path    string
	parts   []string
	methods Object
}

func apiPointer(doc Object, ref string) (any, error) {
	invalid := fmt.Errorf("unresolved local OpenAPI reference %.256q", ref)
	pointer, err := url.PathUnescape(strings.TrimPrefix(ref, "#"))
	if !strings.HasPrefix(ref, "#") || err != nil || !utf8.ValidString(pointer) || !strings.HasPrefix(pointer, "/") || badPointer.MatchString(pointer) {
		return nil, invalid
	}
	var target any = doc
	for raw := range strings.SplitSeq(pointer[1:], "/") {
		key := strings.ReplaceAll(strings.ReplaceAll(raw, "~1", "/"), "~0", "~")
		if a, ok := target.([]any); ok {
			i, e := strconv.Atoi(key)
			if e != nil || i < 0 || i >= len(a) || strconv.Itoa(i) != key {
				return nil, invalid
			}
			target = a[i]
		} else {
			var ok bool
			target, ok = obj(target)[key]
			if !ok {
				return nil, invalid
			}
		}
	}
	if _, boolean := target.(bool); !boolean && obj(target) == nil {
		return nil, invalid
	}
	return target, nil
}

func inlineAPI(v any, doc Object) (any, error) {
	left := 100000
	resolving := make(map[string]bool)
	modern := strings.HasPrefix(str(doc["openapi"]), "3.1")
	var visit func(any, int, bool, bool) (any, error)
	visit = func(v any, depth int, schema, names bool) (any, error) {
		left--
		if depth > 64 || left < 0 {
			return nil, errors.New("OpenAPI reference expansion exceeds the import limit")
		}
		switch value := v.(type) {
		case []any:
			out := make([]any, len(value))
			for i, x := range value {
				val, e := visit(x, depth+1, schema, false)
				if e != nil {
					return nil, e
				}
				out[i] = val
			}
			return out, nil
		case Object:
			if ref, present := value["$ref"].(string); !names && present {
				if resolving[ref] {
					return Object{}, nil
				}
				target, err := apiPointer(doc, ref)
				if err != nil {
					return nil, err
				}
				resolving[ref] = true
				base, err := visit(target, depth+1, schema, false)
				delete(resolving, ref)
				if err != nil || !modern || len(value) == 1 {
					return base, err
				}
				// A Reference Object may override its annotations. In a 3.1
				// Schema Object the constraints next to $ref apply as well.
				if !schema {
					for _, key := range []string{"summary", "description"} {
						if annotation, ok := value[key].(string); ok && obj(base) != nil {
							obj(base)[key] = annotation
						}
					}
					return base, nil
				}
				siblings := maps.Clone(value)
				delete(siblings, "$ref")
				other, err := visit(siblings, depth+1, true, false)
				if err != nil {
					return nil, err
				}
				return Object{"allOf": []any{base, other}}, nil
			} else if !names && has(value, "$ref") {
				return nil, errors.New("expected a local OpenAPI reference")
			}
			out := Object{}
			for key, x := range value {
				if !names && slices.Contains([]string{"example", "examples", "enum", "default", "const"}, key) {
					out[key] = x
					continue
				}
				collection := !names && slices.Contains([]string{"properties", "$defs", "definitions", "patternProperties", "dependentSchemas"}, key)
				val, e := visit(x, depth+1, schema || key == "schema", collection)
				if e != nil {
					return nil, e
				}
				out[key] = val
			}
			return out, nil
		default:
			return v, nil
		}
	}
	return visit(v, 0, false, false)
}

func normalizeAPI(v any, legacy bool) error {
	m := obj(v)
	if m == nil {
		return nil
	}
	for key, limit := range map[string]int{"title": 256, "description": 2048} {
		if s, ok := m[key].(string); ok {
			m[key] = cleanMetadata(s, limit)
		} else {
			delete(m, key)
		}
	}
	if legacy {
		if kind := str(m["type"]); kind != "" && kind != "null" && m["nullable"] == true {
			m["type"] = []any{kind, "null"}
		}
		delete(m, "nullable")
		for inclusive, exclusive := range map[string]string{"minimum": "exclusiveMinimum", "maximum": "exclusiveMaximum"} {
			switch m[exclusive] {
			case false:
				delete(m, exclusive)
			case true:
				if _, ok := numeric(m[inclusive]); !ok {
					return errors.New("OpenAPI 3.0 exclusive bounds require a numeric limit")
				}
				m[exclusive] = m[inclusive]
				delete(m, inclusive)
			}
		}
	}
	for _, s := range obj(m["properties"]) {
		if err := normalizeAPI(s, legacy); err != nil {
			return err
		}
	}
	for _, k := range []string{"items", "additionalProperties", "not"} {
		if err := normalizeAPI(m[k], legacy); err != nil {
			return err
		}
	}
	for _, k := range []string{"oneOf", "anyOf", "allOf"} {
		for _, s := range list(m[k]) {
			if err := normalizeAPI(s, legacy); err != nil {
				return err
			}
		}
	}
	return nil
}
func apiParameters(doc, item, operation Object, includeSensitive bool) ([]Object, error) {
	seen := make(map[string]int)
	result := []Object{}
	for _, source := range []Object{item, operation} {
		for _, v := range list(source["parameters"]) {
			data, err := inlineAPI(v, doc)
			if err != nil {
				return nil, err
			}
			param := obj(data)
			name, ok := param["name"].(string)
			loc := str(param["in"])
			if !ok || name == "" || !slices.Contains([]string{"path", "query", "header", "cookie"}, loc) {
				return nil, errors.New("expected a named OpenAPI parameter in path, query, header or cookie")
			}
			if loc == "cookie" {
				continue
			}
			if loc == "header" {
				if !httpguts.ValidHeaderFieldName(name) {
					return nil, errors.New("invalid OpenAPI header name")
				}
				name = strings.ToLower(name)
				// Opting in to credential parameters never gives a caller
				// control of the HTTP authority, framing or body encoding.
				switch name {
				case "host", "content-length", "transfer-encoding", "connection", "content-type",
					"content-encoding", "upgrade", "trailer", "te":
					continue
				}
				if !includeSensitive && slices.Contains([]string{"authorization", "cookie", "proxy-authorization", "set-cookie"}, name) {
					continue
				}
			}
			key := loc + ":" + name
			if i, ok := seen[key]; ok {
				result[i] = param
			} else {
				seen[key] = len(result)
				result = append(result, param)
			}
		}
	}
	return result, nil
}

func apiKind(v any, kind string) bool {
	t := obj(v)["type"]
	return t == kind || slices.Contains(asStrings(t), kind)
}
func checkAPIParameter(p Object) error {
	query := p["in"] == "query"
	style := "simple"
	if query {
		style = "form"
	}
	s := obj(p["schema"])
	items := s["items"]
	_, boolExplode := p["explode"].(bool)
	if has(p, "content") || has(p, "style") && p["style"] != style || has(p, "explode") && !boolExplode ||
		has(p, "allowReserved") && p["allowReserved"] != false || apiKind(s, "object") ||
		apiKind(s, "array") && (!query || p["explode"] == false || apiKind(items, "object") || apiKind(items, "array")) {
		return errors.New("use scalar parameters or exploded form query arrays")
	}
	return nil
}

func apiReadOnly(schema Object) bool {
	if schema["readOnly"] == true {
		return true
	}
	for _, child := range list(schema["allOf"]) {
		if apiReadOnly(obj(child)) {
			return true
		}
	}
	return false
}

// Record read-only fields separately from the advertised input schema so even
// an open schema cannot forward a caller-supplied, server-assigned value.
type apiWriteMask struct {
	blocked           map[string]bool
	properties        map[string]*apiWriteMask
	items, additional *apiWriteMask
}

func (m *apiWriteMask) accepts(v any) bool {
	if m == nil {
		return true
	}
	switch data := v.(type) {
	case Object:
		for name, value := range data {
			if m.blocked[name] {
				return false
			}
			child, known := m.properties[name]
			if !known {
				child = m.additional
			}
			if !child.accepts(value) {
				return false
			}
		}
	case []any:
		if m.items != nil {
			for _, value := range data {
				if !m.items.accepts(value) {
					return false
				}
			}
		}
	}
	return true
}

// Apply removals to required lists across allOf, where a declaration and
// requirement can differ. Union the read-only rules of alternative branches.
func (m *apiWriteMask) project(schema Object) {
	if schema == nil {
		return
	}
	var group []Object
	var collect func(Object)
	collect = func(s Object) {
		group = append(group, s)
		for _, part := range list(s["allOf"]) {
			collect(obj(part))
		}
	}
	collect(schema)
	remove := map[string]bool{}
	for _, s := range group {
		for name, prop := range obj(s["properties"]) {
			if apiReadOnly(obj(prop)) {
				remove[name] = true
			}
		}
	}
	for _, s := range group {
		props := obj(s["properties"])
		for name, prop := range props {
			if remove[name] {
				if m.blocked == nil {
					m.blocked = make(map[string]bool)
				}
				m.blocked[name] = true
				delete(props, name)
			} else {
				if m.properties == nil {
					m.properties = make(map[string]*apiWriteMask)
				}
				if m.properties[name] == nil {
					m.properties[name] = new(apiWriteMask)
				}
				m.properties[name].project(obj(prop))
			}
		}
		if required, ok := s["required"].([]any); ok && len(remove) > 0 {
			required = slices.DeleteFunc(required, func(v any) bool { name, ok := v.(string); return ok && remove[name] })
			if len(required) == 0 {
				delete(s, "required")
			} else {
				s["required"] = required
			}
		}
		if child := obj(s["items"]); child != nil {
			if m.items == nil {
				m.items = new(apiWriteMask)
			}
			m.items.project(child)
		}
		if child := obj(s["additionalProperties"]); child != nil {
			if m.additional == nil {
				m.additional = new(apiWriteMask)
			}
			m.additional.project(child)
		}
		for _, key := range []string{"oneOf", "anyOf"} {
			for _, part := range list(s[key]) {
				m.project(obj(part))
			}
		}
	}
}

type apiBody struct {
	mediaType string
	mask      apiWriteMask
}

func apiSchema(parameters []Object, doc, op Object, legacy bool) (Object, *apiBody, error) {
	required := []string{}
	properties := Object{}
	for _, p := range parameters {
		if err := checkAPIParameter(p); err != nil {
			return nil, nil, err
		}
		field := str(p["name"])
		if flag, ok := p["schema"].(bool); ok {
			properties[field] = flag
		} else {
			s := obj(p["schema"])
			if s == nil {
				s = Object{"type": "string"}
			}
			if str(p["description"]) != "" {
				s["description"] = p["description"]
			}
			properties[field] = s
		}
		if p["required"] == true || p["in"] == "path" {
			required = append(required, field)
		}
	}
	body, err := inlineAPI(op["requestBody"], doc)
	if err != nil {
		return nil, nil, err
	}
	media := obj(obj(body)["content"])
	var spec *apiBody
	if body != nil {
		contentType := ""
		for _, raw := range slices.Sorted(maps.Keys(media)) {
			kind, _, err := mime.ParseMediaType(raw)
			if err != nil || obj(media[raw]) == nil || strings.Contains(kind, "*") {
				continue
			}
			if kind == "application/json" {
				contentType = raw
				break
			}
			if contentType == "" && strings.HasPrefix(kind, "application/") && strings.HasSuffix(kind, "+json") {
				contentType = raw
			}
		}
		if contentType == "" {
			return nil, nil, errors.New("OpenAPI request bodies require application/json or application/*+json")
		}
		spec = &apiBody{mediaType: contentType}
		part := obj(media[contentType])
		if part["schema"] == nil {
			properties["body"] = Object{"type": "object"}
		} else {
			properties["body"] = part["schema"]
			spec.mask.project(obj(part["schema"]))
		}
		if obj(body)["required"] == true {
			required = append(required, "body")
		}
	}
	schema := Object{"type": "object", "properties": properties}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema, spec, normalizeAPI(schema, legacy)
}

func apiSegments(path string) ([]string, error) {
	parts := []string{}
	for segment := range strings.SplitSeq(path, "/") {
		if segment == "" {
			continue
		}
		s, err := url.PathUnescape(segment)
		if err != nil || !utf8.ValidString(s) {
			return nil, errors.New("invalid path encoding")
		}
		parts = append(parts, strings.ToLower(s))
	}
	return parts, nil
}
func matchesAPIRoute(pattern, parts []string) bool {
	if len(pattern) != len(parts) {
		return false
	}
	for i, p := range pattern {
		prefix, _, templated := strings.Cut(p, "{")
		if !templated && p != parts[i] || templated && (!strings.HasPrefix(parts[i], prefix) || !strings.HasSuffix(parts[i], p[strings.LastIndex(p, "}")+1:])) {
			return false
		}
	}
	return true
}
func apiEncoded(s string, form bool) string {
	var buf strings.Builder
	safe := "-._~!'()*"
	if form {
		safe = "-._*"
	}
	for i := 0; i < len(s); i++ {
		b := s[i]
		switch {
		case b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.IndexByte(safe, b) >= 0:
			buf.WriteByte(b)
		case b == ' ' && form:
			buf.WriteByte('+')
		default:
			fmt.Fprintf(&buf, "%%%02X", b)
		}
	}
	return buf.String()
}
func apiScalar(v any) (string, error) {
	if s, ok := v.(string); ok {
		return s, nil
	}
	if _, ok := v.(bool); ok {
		return strconv.FormatBool(v.(bool)), nil
	}
	if n, ok := numeric(v); ok {
		if math.Abs(n) >= 1<<53 {
			return "", errors.New("OpenAPI parameters outside the safe integer range must use strings")
		}
		return StableStringify(v)
	}
	return "", errors.New("unsupported parameter value")
}

func apiRequest(op OpenAPIOperation, routes []apiPath, params []Object, args Object) (string, http.Header, error) {
	path, headers, query := op.Path, http.Header{}, []string{}
	for _, p := range params {
		k := str(p["name"])
		v := args[k]
		if v == nil {
			continue
		}
		if a, ok := v.([]any); ok && p["in"] == "query" && p["explode"] != false {
			for _, item := range a {
				s, err := apiScalar(item)
				if err != nil {
					return "", nil, err
				}
				query = append(query, apiEncoded(k, true)+"="+apiEncoded(s, true))
			}
			continue
		}
		s, err := apiScalar(v)
		if err != nil {
			return "", nil, err
		}
		switch p["in"] {
		case "path":
			if s == "" || s == "." || s == ".." || badSegment.MatchString(s) {
				return "", nil, errors.New("expected a single unencoded path segment")
			}
			path = strings.Replace(path, "{"+k+"}", apiEncoded(s, false), 1)
		case "query":
			query = append(query, apiEncoded(k, true)+"="+apiEncoded(s, true))
		case "header":
			headers.Set(k, s)
		}
	}
	if strings.Contains(path, "{") {
		return "", nil, errors.New("unresolved path variable")
	}
	parts, err := apiSegments(path)
	if err != nil {
		return "", nil, err
	}
	for _, other := range routes {
		if other.path == op.Path || !has(other.methods, op.Method, "$ref") || strings.Contains(other.path, "{") && !strings.Contains(op.Path, "{") {
			continue
		}
		if matchesAPIRoute(other.parts, parts) {
			return "", nil, errors.New("ambiguous OpenAPI operation")
		}
	}
	if len(query) > 0 {
		path += "?" + strings.Join(query, "&")
	}
	return path, headers, nil
}

func apiHandler(o OpenAPIOptions, op OpenAPIOperation, routes []apiPath, params []Object, body *apiBody) Handler {
	return func(c *Call, args Object) (Object, error) {
		if body != nil && !body.mask.accepts(args["body"]) {
			return nil, errors.New("OpenAPI request contains a read-only property")
		}
		path, headers, err := apiRequest(op, routes, params, args)
		if err != nil {
			return nil, err
		}
		base, e := url.Parse(o.BaseURL)
		if e != nil || base.Hostname() == "" || base.User != nil || base.Scheme != "http" && base.Scheme != "https" || base.RawQuery != "" || base.Fragment != "" {
			return nil, errors.New("configure a fixed HTTP upstream")
		}
		if o.Headers != nil {
			for k, v := range o.Headers(op) {
				headers.Set(k, v)
			}
		}
		if o.UpstreamAuth != nil {
			credential, err := o.UpstreamAuth(c.Context)
			if err != nil {
				return nil, err
			}
			header := o.AuthHeader
			if header == "" {
				header = "Authorization"
			}
			headers.Set(header, credential)
		}
		var data io.Reader
		if v, ok := args["body"]; ok && body != nil {
			headers.Set("Content-Type", body.mediaType)
			raw, err := json.Marshal(v)
			if err != nil {
				return nil, err
			}
			data = bytes.NewReader(raw)
		}
		req, err := http.NewRequestWithContext(c.Context, strings.ToUpper(op.Method), o.BaseURL+path, data)
		if err != nil {
			return nil, errors.New("invalid upstream request")
		}
		req.Header = headers
		transport := o.Transport
		if transport == nil {
			transport = directTransport
		}
		res, err := transport.RoundTrip(req)
		if err != nil {
			return nil, errors.New("upstream request failed")
		}
		defer res.Body.Close()
		if res.StatusCode >= 300 && res.StatusCode < 400 {
			return nil, errors.New("unexpected redirect")
		}
		raw, err := io.ReadAll(res.Body)
		if err != nil {
			return nil, errors.New("upstream response interrupted")
		}
		text := string(raw)
		result := Object{}
		if res.StatusCode < 200 || res.StatusCode >= 300 {
			result["isError"] = true
			text = fmt.Sprintf("HTTP %d %s\n\n%s", res.StatusCode, http.StatusText(res.StatusCode), text)
		}
		result["content"] = []any{Object{"type": "text", "text": text}}
		return result, nil
	}
}

// ImportOpenAPITools accepts a parsed document or text and an explicit parser.
// It returns no tools on failure. Register each result with Gateway.Tool.
func ImportOpenAPITools(input any, o OpenAPIOptions) ([]Tool, error) {
	if s, ok := input.(string); ok {
		if o.ParseDocument == nil {
			return nil, errors.New("a text document requires a parser")
		}
		var err error
		input, err = o.ParseDocument(s)
		if err != nil {
			return nil, err
		}
	}
	raw, err := json.Marshal(input)
	var doc Object
	if err != nil || json.Unmarshal(raw, &doc) != nil || doc == nil {
		return nil, errors.New("expected OpenAPI object")
	}
	v := str(doc["openapi"])
	if doc["swagger"] == "2.0" {
		return nil, errors.New("Swagger 2.0 is not supported. Convert the document to OpenAPI 3 first")
	}
	legacy := v == "3.0" || strings.HasPrefix(v, "3.0.")
	if a := list(doc["servers"]); o.BaseURL == "" && len(a) != 0 {
		o.BaseURL = str(obj(a[0])["url"])
	}
	o.BaseURL = strings.TrimRight(o.BaseURL, "/")
	paths := obj(doc["paths"])
	routes := []apiPath{}
	for _, path := range slices.Sorted(maps.Keys(paths)) {
		if !strings.HasPrefix(path, "/") || obj(paths[path]) == nil {
			continue
		}
		parts, err := apiSegments(path)
		if err != nil {
			return nil, err
		}
		routes = append(routes, apiPath{path, parts, obj(paths[path])})
	}
	names := map[string]bool{}
	tools := []Tool{}
	for _, route := range routes {
		for _, method := range []string{"get", "post", "put", "patch", "delete"} {
			op := obj(route.methods[method])
			if op == nil {
				continue
			}
			source := OpenAPIOperation{method, route.path, str(op["operationId"])}
			if o.Filter != nil && !o.Filter(source) {
				continue
			}
			key := source.OperationID
			if o.Name != nil {
				key = o.Name(source)
			} else if strings.TrimSpace(key) == "" {
				key = method + "_" + source.Path
			}
			key = strings.Trim(openAPISlug.ReplaceAllString(key, "_"), "_")
			if key == "" {
				key = "tool"
			}
			if len(key) > 64 {
				key = key[:64]
			}
			if names[key] {
				return nil, errors.New("duplicate imported tool name")
			}
			names[key] = true
			params, err := apiParameters(doc, route.methods, op, o.IncludeSensitiveHeaders)
			if err != nil {
				return nil, err
			}
			schema, body, err := apiSchema(params, doc, op, legacy)
			if err != nil {
				return nil, err
			}
			description, ok := op["summary"].(string)
			if !ok || strings.TrimSpace(description) == "" {
				description, ok = op["description"].(string)
			}
			if !ok || strings.TrimSpace(description) == "" {
				description = strings.ToUpper(method) + " " + source.Path
			}
			t := Tool{Name: key, Description: cleanMetadata(description, 2048), InputSchema: schema, Handle: apiHandler(o, source, routes, params, body)}
			if o.Scopes != nil {
				t.Scopes = o.Scopes(source)
			}
			t.Public = len(t.Scopes) == 0 && o.Public != nil && o.Public(source)
			t.RequiresApproval = o.RequireApproval != nil && o.RequireApproval(source)
			tools = append(tools, t)
		}
	}
	return tools, nil
}

package standalone

import (
	"bytes"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

var (
	versions  = regexp.MustCompile("^3\\.[01](?:\\.[0-9]+)?$")
	segment   = regexp.MustCompile("^[a-zA-Z0-9_.~-]+$")
	variable  = regexp.MustCompile("^\\{([a-zA-Z0-9_]+)\\}$")
	pathValue = regexp.MustCompile("^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$")
	plainPath = regexp.MustCompile("^[a-zA-Z0-9._~/-]+$")
)

// Every selected operation has exactly one allowed HTTP method and base path.
// Requests get fresh service headers. Never inherit caller credentials.
type boundOperation struct {
	source ag.FederationSource
	method string
	base   *url.URL
	body   bool
	client http.RoundTripper
}

func (t boundOperation) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method != t.method || r.URL.Scheme != t.base.Scheme || r.URL.Host != t.base.Host || r.URL.User != nil ||
		!strings.HasPrefix(r.URL.EscapedPath(), t.base.EscapedPath()+"/") || !plainPath.MatchString(r.URL.EscapedPath()) {
		return nil, invalid
	}
	request := r.Clone(r.Context())
	request.Header = make(http.Header)
	if t.source.Headers != nil {
		h, e := t.source.Headers(r.Context())
		if e != nil {
			return nil, e
		}
		request.Header = h
	}
	request.Header.Set("Accept", "application/json")
	if r.Body != nil {
		if !t.body {
			return nil, invalid
		}
		request.Header.Set("Content-Type", "application/json")
	}
	res, err := t.client.RoundTrip(request)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	mime, _, _ := strings.Cut(res.Header.Get("Content-Type"), ";")
	mime = strings.ToLower(strings.TrimSpace(mime))
	if res.StatusCode < 200 || res.StatusCode >= 300 || res.ContentLength > maxBytes ||
		mime != "application/json" && !strings.HasSuffix(mime, "+json") {
		return nil, invalid
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, maxBytes+1))
	if err != nil || len(data) > maxBytes {
		return nil, invalid
	}
	res.Body = io.NopCloser(bytes.NewReader(data))
	return res, nil
}

func (d *decoder) apiTool(doc object, src ag.FederationSource, id string, rule ag.FederatedTool) (ag.Tool, error) {
	d.text(doc["openapi"], maxBytes, versions)
	var path, method string
	var parent, operation object
	for name, v := range d.object(doc["paths"], "") {
		item := d.object(v, "")
		for verb, raw := range item {
			op, ok := raw.(object)
			if ok && op["operationId"] == id {
				if operation != nil {
					return ag.Tool{}, invalid
				}
				path, method, parent, operation = name, verb, item, op
			}
		}
	}
	if d.err != nil || method != "get" && method != "post" || !strings.HasPrefix(path, "/") {
		return ag.Tool{}, invalid
	}
	slots := map[string]bool{}
	for _, part := range strings.Split(strings.TrimSuffix(path[1:], "/"), "/") {
		if match := variable.FindStringSubmatch(part); match != nil {
			if slots[match[1]] {
				return ag.Tool{}, invalid
			}
			slots[match[1]] = true
		} else if !segment.MatchString(part) || part == "." || part == ".." {
			return ag.Tool{}, invalid
		}
	}
	names := map[string]bool{}
	for _, values := range []object{parent, operation} {
		for _, v := range d.array(values, "parameters") {
			p := d.object(v, "")
			name := d.text(p["name"], maxBytes, toolText)
			_, ref := p["$ref"]
			if ref || name == "body" || names[name] || p["in"] != "query" && p["in"] != "path" {
				return ag.Tool{}, invalid
			}
			names[name] = true
			if p["in"] == "path" {
				if !slots[name] {
					return ag.Tool{}, invalid
				}
				slots[name] = false
			}
		}
	}
	for _, missing := range slots {
		if missing {
			return ag.Tool{}, invalid
		}
	}
	body, allows := operation["requestBody"]
	if allows {
		d.require(method == "post")
		d.object(d.object(d.object(body, "")["content"], "")["application/json"], "")
	}
	base := strings.TrimRight(src.URL, "/")
	origin, err := url.Parse(base)
	if err != nil || d.err != nil {
		return ag.Tool{}, invalid
	}
	transport := src.Transport
	if transport == nil {
		transport = &http.Transport{DisableCompression: true, MaxResponseHeaderBytes: 65536, IdleConnTimeout: 30 * time.Second, MaxIdleConnsPerHost: 100}
	}
	imported, err := ag.ImportOpenAPITools(doc, ag.OpenAPIOptions{
		BaseURL: base, Filter: func(op ag.OpenAPIOperation) bool { return op.OperationID == id },
		Transport: boundOperation{src, strings.ToUpper(method), origin, allows, transport},
	})
	if err != nil || len(imported) != 1 {
		return ag.Tool{}, invalid
	}
	tool := imported[0]
	tool.InputSchema["additionalProperties"] = false
	tool.Name, tool.Public, tool.Scopes, tool.Annotations = src.Namespace+"__"+id, rule.Public, slices.Clone(rule.Scopes), rule.Annotations
	tool.TimeoutMS = *src.TimeoutMS
	invoke := tool.Handle
	tool.Handle = func(call *ag.Call, args object) (object, error) {
		fail := func() (object, error) {
			return object{"isError": true, "content": []any{object{"type": "text", "text": "The upstream API could not complete the request."}}}, nil
		}
		for key := range slots {
			switch x := args[key].(type) {
			case string:
				if !pathValue.MatchString(x) {
					return fail()
				}
			case float64, int, int64:
				value, err := ag.StableStringify(x)
				if err != nil || !pathValue.MatchString(value) {
					return fail()
				}
			default:
				return fail()
			}
		}
		if v, ok := args["body"]; ok {
			if _, valid := v.(object); !allows || !valid {
				return fail()
			}
		}
		reply, e := invoke(call, args)
		if e != nil || reply["isError"] == true {
			return fail()
		}
		text := reply["content"].([]any)[0].(object)["text"].(string)
		data, e := jsonwire.StrictObject([]byte(text))
		if e != nil {
			return fail()
		}
		reply["structuredContent"] = data
		return reply, nil
	}
	return tool, nil
}

package gateway

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func apiDocument(op Object) Object {
	return Object{"openapi": "3.1.0", "paths": Object{"/orders": Object{"post": op}}}
}

func apiContent(mime string, schema any) Object {
	return Object{"content": Object{mime: Object{"schema": schema}}}
}

func TestOpenAPITransportHeadersStayHostControlled(t *testing.T) {
	params := []any{}
	for _, name := range []string{"Host", "Content-Length", "transfer-encoding", "Connection", "Content-Type",
		"Content-Encoding", "UPGRADE", "Trailer", "TE", "Authorization", "X-Region"} {
		params = append(params, Object{"name": name, "in": "header", "required": true, "schema": Object{"type": "string"}})
	}
	for _, include := range []bool{true, false} {
		doc := apiDocument(Object{"parameters": params})
		tools, err := ImportOpenAPITools(doc, OpenAPIOptions{IncludeSensitiveHeaders: include})
		if err != nil || len(tools) != 1 {
			t.Fatal(tools, err)
		}
		properties := obj(tools[0].InputSchema["properties"])
		want := 1
		if include {
			want++
		}
		if len(properties) != want || !has(properties, "X-Region") || has(properties, "Authorization") != include {
			t.Fatalf("unexpected header parameters %v", properties)
		}
	}
	invalid := apiDocument(Object{"parameters": []any{Object{"name": " Host", "in": "header"}}})
	if _, err := ImportOpenAPITools(invalid, OpenAPIOptions{IncludeSensitiveHeaders: true}); err == nil {
		t.Fatal("accepted an invalid header name")
	}
}

func TestOpenAPIReferenceContracts(t *testing.T) {
	for _, version := range []string{"3.0.3", "3.1.0"} {
		op := Object{"operationId": nil, "summary": nil, "parameters": []any{
			Object{"$ref": "#/components/parameters/limit%20field"},
			Object{"name": "allow", "in": "query", "schema": Object{"$ref": "#/components/schemas/accept"}},
			Object{"name": "deny", "in": "query", "schema": Object{"$ref": "#/components/schemas/reject"}},
		}}
		doc := apiDocument(op)
		doc["openapi"] = version
		doc["components"] = Object{
			"schemas":    Object{"A/B": Object{"type": "integer", "maximum": 20}, "accept": true, "reject": false},
			"parameters": Object{"limit field": Object{"name": "limit", "in": "query", "schema": Object{"$ref": "#%2Fcomponents%2Fschemas%2FA~1B", "maximum": 50, "minimum": 10}}},
		}
		tools, err := ImportOpenAPITools(doc, OpenAPIOptions{})
		if err != nil || len(tools) != 1 || tools[0].Name != "post_orders" {
			t.Fatal(version, err, tools)
		}
		schema := tools[0].InputSchema
		for _, tc := range []struct {
			args Object
			pass bool
		}{
			{Object{"limit": 25}, false},
			{Object{"limit": 15}, true},
			{Object{"limit": 5}, version == "3.0.3"},
			{Object{"allow": true}, true},
			{Object{"deny": true}, false},
		} {
			if err := Validate(schema, tc.args, false); (err == nil) != tc.pass {
				t.Fatal(version, tc.args, schema, err)
			}
		}
	}
}

func TestOpenAPIRejectUnsupported(t *testing.T) {
	cases := []Object{
		{"swagger": "2.0"},
		apiDocument(Object{"parameters": []any{Object{"name": "value", "in": "formData"}}}),
		apiDocument(Object{"parameters": []any{Object{"$ref": "#/components/parameters/missing"}}}),
		apiDocument(Object{"requestBody": Object{"$ref": "#/components/missing"}}),
		apiDocument(Object{"requestBody": Object{"$ref": "https://external.invalid/document"}}),
		apiDocument(Object{"requestBody": apiContent("application/json", Object{"$ref": "#/a%X"})}),
	}
	for _, kind := range []string{"text/plain", "multipart/form-data", "application/x-www-form-urlencoded", "application/*+json"} {
		cases = append(cases, apiDocument(Object{"requestBody": apiContent(kind, Object{})}))
	}
	for _, doc := range cases {
		if tools, err := ImportOpenAPITools(doc, OpenAPIOptions{}); err == nil || len(tools) != 0 {
			t.Fatal(doc, err)
		}
	}
}

func TestOpenAPIJSONAndReadOnly(t *testing.T) {
	const kind = "application/merge-patch+json"
	var calls int
	var received any
	transport := agentTransport(func(req *http.Request) (*http.Response, error) {
		calls++
		if req.Header.Get("Content-Type") != kind {
			t.Fatal(req.Header)
		}
		if err := json.NewDecoder(req.Body).Decode(&received); err != nil {
			return nil, err
		}
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})
	create := func(body any) Tool {
		doc := apiDocument(Object{"requestBody": Object{"$ref": "#/components/requestBodies/payload%20fields"}})
		doc["components"] = Object{"requestBodies": Object{"payload fields": apiContent(kind, body)}}
		tools, err := ImportOpenAPITools(doc, OpenAPIOptions{Transport: transport, BaseURL: "https://upstream.invalid"})
		if err != nil || len(tools) != 1 {
			t.Fatal(err)
		}
		return tools[0]
	}
	call := &Call{Context: t.Context()}
	raw := `{"edition":"draft"}`
	if _, err := create(Object{"type": "string"}).Handle(call, Object{"body": raw}); err != nil || received != raw {
		t.Fatal(err, received)
	}
	entry := Object{"allOf": []any{
		Object{"type": "object", "required": []string{"id", "title"}},
		Object{"properties": Object{"id": Object{"readOnly": true, "type": "string"}, "title": Object{"type": "string"}}},
	}}
	tool := create(Object{"type": "array", "items": entry})
	plain := Object{"body": []any{Object{"title": "tea"}}}
	advertised, _ := json.Marshal(tool.InputSchema)
	if strings.Contains(string(advertised), `"id"`) {
		t.Fatal(string(advertised))
	}
	if err := Validate(tool.InputSchema, plain, false); err != nil {
		t.Fatal(err)
	}
	if _, err := tool.Handle(call, plain); err != nil {
		t.Fatal(err)
	}
	if _, err := tool.Handle(call, Object{"body": []any{Object{"id": "assigned", "title": "tea"}}}); err == nil || calls != 2 {
		t.Fatal(calls, err)
	}
}

func TestOpenAPISafeParameters(t *testing.T) {
	for _, key := range []string{"path", "query", "header"} {
		method := OpenAPIOperation{Method: "get", Path: "/lookup"}
		if key == "path" {
			method.Path += "/{id}"
		}
		params := []Object{{"name": "id", "in": key}}
		for _, value := range []any{int64(1 << 53), int64(1<<53 + 1), float64(-1 << 53)} {
			if _, _, err := apiRequest(method, nil, params, Object{"id": value}); err == nil {
				t.Fatal(key, value)
			}
		}
		if _, _, err := apiRequest(method, nil, params, Object{"id": float64(1000000)}); err != nil {
			t.Fatal(key, err)
		}
	}
}

func TestLazySchemaPathsAndMalformedRules(t *testing.T) {
	name := strings.Repeat("p", 1<<13)
	items := make([]any, 2048)
	for i := range items {
		items[i] = "ok"
	}
	schema := Object{"type": "object", "additionalProperties": Object{"type": "array", "items": Object{"anyOf": []any{false, Object{"type": "string"}}}}}
	if err := Validate(schema, Object{name: items}, false); err != nil {
		t.Fatal(err)
	}
	items[1700] = false
	err := Validate(schema, Object{name: items}, false)
	if err == nil || err.Error() != "$."+name+"[1700]: anyOf" {
		t.Fatal("incorrect error path")
	}
	for _, s := range []Object{{"required": "id"}, {"required": []any{"valid", false}}, {"required": nil}, {"minLength": "1"}, {"maxLength": false}, {"minItems": -1}, {"maxItems": 0.5}} {
		if Validate(s, Object{}, false) != errInvalid {
			t.Fatal(s)
		}
	}
	if !validFormat("id+alias@example.org", "email") || !validFormat("00000000-0000-0000-0000-000000000000", "uuid") {
		t.Fatal("format validation failed")
	}
}

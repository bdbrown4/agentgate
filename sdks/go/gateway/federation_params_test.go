package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestFederatedParameterHeaders(t *testing.T) {
	prop := func(kind, field string) Object { return Object{"type": kind, "x-mcp-header": field} }
	schema := Object{"type": "object", "properties": Object{
		"q": prop("string", "Region"),
		"nested": Object{"type": "object", "properties": Object{
			"active": prop("boolean", "Active"), "n": prop("integer", "Count"),
		}},
		"optional": prop("string", "Unused"),
	}}
	calls := make(chan http.Header, 16)
	transport := agentTransport(func(r *http.Request) (*http.Response, error) {
		var msg Object
		if err := json.NewDecoder(r.Body).Decode(&msg); err != nil {
			return nil, err
		}
		var data Object
		switch msg["method"] {
		case "server/discover":
			data = Object{"supportedVersions": []string{Current}}
		case "tools/list":
			data = Object{"tools": []Object{{"name": "lookup", "inputSchema": schema}}}
		case "tools/call":
			calls <- r.Header.Clone()
			data = Object{"content": []Object{{"type": "text", "text": "ok"}}}
		default:
			return nil, invalidFederation
		}
		reply := rpcSuccess(msg["id"], data)
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(bytes.NewReader(jsonBytes(reply)))}, nil
	})
	source := FederationSource{Namespace: "shop", URL: "https://upstream.invalid", Transport: transport, Headers: func(context.Context) (http.Header, error) {
		return http.Header{"Mcp-Param-Unused": {"ignored"}, "Mcp-Param-Region": {"ignored"}}, nil
	}}
	g, e := NewFederatedGateway(t.Context(), Options{Name: "Local", URL: "https://example.org"}, FederationOptions{MCP: []FederatedMCP{{FederationSource: source, ProtocolVersion: Current, Tools: map[string]FederatedTool{"lookup": {Public: true}}}}})
	if e != nil {
		t.Fatal(e)
	}
	for raw, encoded := range map[string]string{"ASCII value": "ASCII value", "Zürich": "=?base64?WsO8cmljaA==?=", " x ": "=?base64?IHgg?=", "line\nfeed": "=?base64?bGluZQpmZWVk?=", "=?base64?eA==?=": "=?base64?PT9iYXNlNjQ/ZUE9PT89?="} {
		args := Object{"q": raw, "nested": Object{"active": false, "n": 1000000}}
		call := Object{"id": 1, "jsonrpc": "2.0", "method": "tools/call", "params": Object{"name": "shop__lookup", "arguments": args}}
		out := request(g, "", string(jsonBytes(call)))
		if !strings.Contains(out.Body.String(), "ok") {
			t.Fatal(out.Body)
		}
		select {
		case h := <-calls:
			if h.Get("Mcp-Name") != "lookup" || h.Get("Mcp-Param-Region") != encoded || h.Get("Mcp-Param-Active") != "false" || h.Get("Mcp-Param-Count") != "1000000" || h.Values("Mcp-Param-Unused") != nil {
				t.Fatal(raw, h)
			}
		default:
			t.Fatal("no dispatch")
		}
	}
}

func TestInvalidFederatedHeaders(t *testing.T) {
	label := Object{"type": "string", "x-mcp-header": "field"}
	for _, schema := range []Object{
		label,
		{"properties": Object{"x": label, "y": Object{"type": "boolean", "x-mcp-header": "Field"}}},
		{"properties": Object{"x": Object{"type": "integer", "x-mcp-header": "invalid name"}}},
		{"properties": Object{"x": Object{"type": "number", "x-mcp-header": "Amount"}}},
		{"properties": Object{"x": Object{"type": "array", "items": label}}},
		{"oneOf": []any{Object{"properties": Object{"x": label}}}},
	} {
		if _, err := mcpParams(schema); err == nil {
			t.Fatalf("accepted %v", schema)
		}
	}
	headers := map[string]string{}
	param := mcpParam{header: "Mcp-Param-Count", path: []string{"n"}, kind: "integer"}
	for _, n := range []any{1.3, int64(1 << 53), "2"} {
		if param.write(headers, Object{"n": n}) == nil || len(headers) != 0 {
			t.Fatal(n, headers)
		}
	}
}

func TestFederatedCloseStatus(t *testing.T) {
	for _, status := range []int{204, 404, 405, 500} {
		source := &fedSource{FederationSource: FederationSource{URL: "https://upstream.invalid"}, client: &http.Client{
			Transport: agentTransport(func(r *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: status, Body: http.NoBody}, nil
			}),
		}}
		_, _, err := source.exchange(t.Context(), "close", nil, nil)
		if (err != nil) != (status == 500) {
			t.Fatal(status, err)
		}
		if _, _, err := source.exchange(t.Context(), "tools/list", Object{}, nil); err == nil {
			t.Fatal("accepted empty tools/list")
		}
	}
}

func TestNoAmbientServiceProxy(t *testing.T) {
	p, err := newProvider("https://identity.invalid", &http.Client{}, 0, 0)
	if err != nil || p.client.Transport != directTransport || directTransport.Proxy != nil || directTransport.MaxIdleConnsPerHost < 100 {
		t.Fatal(err)
	}
	cfg := FederationOptions{MCP: []FederatedMCP{{FederationSource: FederationSource{URL: "https://192.168.1.1", Namespace: "local"}, Tools: map[string]FederatedTool{"lookup": {Public: true}}}}, Controls: FederationControls{AllowedOrigins: []string{"https://192.168.1.1"}}}
	if _, err = fedPrepare(Options{}, cfg); err == nil {
		t.Fatal("address must be rejected before opening any connection")
	}
}

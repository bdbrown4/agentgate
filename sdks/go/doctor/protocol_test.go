package doctor

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestOfficialSDKDefaultHTTPAndLegacyNegotiation(t *testing.T) {
	server := mcp.NewServer(&mcp.Implementation{Name: "official-go", Version: "1"}, nil)
	defer func() {
		for session := range server.Sessions() {
			_ = session.Close()
		}
	}()
	mcp.AddTool(server, &mcp.Tool{Name: "lookup", Description: "Read the fixture."}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, struct{}, error) {
		t.Error("Doctor called a business tool")
		return nil, struct{}{}, nil
	})
	defaultHandler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil)
	for _, tc := range []struct {
		name     string
		status   int
		discover string
		want     bool
	}{
		{"default SDK settings", 0, "", true},
		{"HTTP legacy peer", 501, "", true},
		{"JSON-RPC legacy peer", 200, `"error":{"code":-32001,"message":"use initialize"}`, true},
		{"authentication required", 401, "", false},
		{"forbidden", 403, "", false},
		{"missing versions", 200, `"result":{"capabilities":{}}`, false},
		{"malformed versions", 200, `"result":{"supportedVersions":["2025-11-25",null]}`, false},
		{"unsupported versions", 200, `"error":{"code":-32022,"message":"no","data":{"supported":["2023-01-01"]}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Mcp-Method") == "server/discover" && tc.status != 0 {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.status)
					if tc.discover != "" {
						_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":1,%s}`, tc.discover)
					}
					return
				}
				defaultHandler.ServeHTTP(w, r)
			}))
			defer ts.Close()
			ctx, stop, r, err := (&Options{Timeout: 2 * time.Second}).init(t.Context(), "http", 5*time.Second)
			if err != nil {
				t.Fatal(err)
			}
			defer stop()
			s := newSite(ctx, ts.URL, SiteOptions{Options: Options{Timeout: 2 * time.Second}, MaxResponseBytes: 512 * 1024}, http.Header{})
			defer s.client.CloseIdleConnections()
			s.endpoint = ts.URL + "/mcp"
			tools := inspectMCP(r, &rpc{wire: s}, []string{"lookup"}, false, nil)
			if r.OK != tc.want || (tools["lookup"] != nil) != tc.want || r.ToolCalls != 0 {
				t.Fatalf("handshake result=%#v, checks=%#v", r.Handshake, r.Checks)
			}
			if tc.want && (r.Handshake["method"] != "initialize" || r.Handshake["protocolVersion"] != revisions[0]) {
				t.Fatalf("expected initialized legacy session: %v", r.Handshake)
			}
		})
	}
}

func TestEventIgnoresUnrelatedTypesAndEmptyEnumIsWellFormed(t *testing.T) {
	for _, prefix := range []string{"event: ping\ndata: {}\n\n", "event: ping\n\n", "data: ignored\nevent: update\r\r"} {
		data, err := event(strings.NewReader(prefix+`data: {"jsonrpc":"2.0","id":3,"result":{}}`+"\n\n"), 3)
		if err != nil || !strings.Contains(string(data), `"id":3`) {
			t.Fatalf("event prefix %q: %q %v", prefix, data, err)
		}
	}
	if !validSchema(object{"type": "object", "properties": object{"n": object{"enum": []any{}}}}, false) || validSchema(object{"enum": nil}, false) {
		t.Fatal("enum array misclassified")
	}
}

func TestRejectsTerminalControlsInToolNames(t *testing.T) {
	for _, name := range []string{"café", "a\u007fb", "a\u009bb", "a\u200eb", "a\u200fb", "a\u202eb", "a\u2066b", "a\u2069b"} {
		_, done, r, err := (&Options{}).init(t.Context(), "http", time.Second)
		if err != nil {
			t.Fatal(err)
		}
		_, err = inspectTools(r, []any{object{"name": name, "inputSchema": object{"type": "object"}}}, object{}, modern, nil)
		done()
		if (err == nil) != (name == "café") {
			t.Fatalf("unsafe name decision %q: %v", name, err)
		}
	}
}

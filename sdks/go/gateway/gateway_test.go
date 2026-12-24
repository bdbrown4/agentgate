package gateway

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func testServer(t *testing.T) *Gateway {
	t.Helper()
	g, err := New(Options{Name: "test", URL: "https://example.org", Keys: []APIKey{{Key: "alice", Scopes: []string{"read"}}, {Key: "bob", Scopes: []string{}}}})
	if err != nil {
		t.Fatal(err)
	}
	return g
}
func request(g *Gateway, token, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "https://example.org/mcp", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("X-API-Key", token)
	}
	w := httptest.NewRecorder()
	g.ServeHTTP(w, req)
	return w
}
func TestSimultaneousCallers(t *testing.T) {
	g := testServer(t)
	schema := Object{"type": "object", "properties": Object{"n": Object{"type": "integer"}}}
	err := g.Tool(Tool{Name: "private", Scopes: []string{"read"}, InputSchema: schema, Handle: func(c *Call, a Object) (Object, error) { return Object{"data": a["n"]}, nil }})
	if err != nil {
		t.Fatal(err)
	}
	schema["properties"] = nil
	if g.Tool(Tool{Name: "undeclared", Handle: func(c *Call, a Object) (Object, error) { return a, nil }}) == nil {
		t.Fatal("implicit access")
	}
	var wg sync.WaitGroup
	for i := 0; i < 48; i++ {
		wg.Go(func() {
			key := "alice"
			if i%2 == 1 {
				key = "bob"
			}
			raw := fmt.Sprintf(`{"jsonrpc":"2.0","method":"tools/call","id":%d,"params":{"name":"private","arguments":{"n":%d}}}`, i, i)
			w := request(g, key, raw)
			if i%2 == 0 && !strings.Contains(w.Body.String(), `"structuredContent"`) || i%2 == 1 && !strings.Contains(w.Body.String(), "Unknown tool") {
				t.Errorf("caller %d misclassified: %s", i, w.Body.String())
			}
		})
	}
	wg.Wait()
	if err := g.Tool(Tool{Name: "late", Handle: func(c *Call, a Object) (Object, error) { return a, nil }}); err == nil {
		t.Fatal("late registration bypassed explicit access checks")
	}
}
func TestCallerCancellation(t *testing.T) {
	g := testServer(t)
	ready := make(chan struct{})
	done := make(chan int, 1)
	if err := g.Tool(Tool{Name: "wait", Public: true, Handle: func(c *Call, a Object) (Object, error) { close(ready); <-c.Done(); return nil, c.Err() }}); err != nil {
		t.Fatal(err)
	}
	go func() {
		done <- request(g, "alice", `{"jsonrpc":"2.0","method":"tools/call","id":"a","params":{"name":"wait"}}`).Code
	}()
	select {
	case <-ready:
	case <-time.After(time.Second * 3):
		t.Fatal("no handler")
	}
	cancel := `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"a"}}`
	if request(g, "bob", cancel).Code != 202 {
		t.Fatal("notification")
	}
	g.MCP.mu.Lock()
	n := len(g.MCP.active)
	g.MCP.mu.Unlock()
	if n != 1 {
		t.Fatal("interfered with another caller")
	}
	if request(g, "alice", cancel).Code != 202 {
		t.Fatal("notification")
	}
	select {
	case status := <-done:
		if status != 202 {
			t.Fatalf("canceled status %d", status)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancellation timeout")
	}
}
func TestOutputGuardAndBrowserAsset(t *testing.T) {
	g := testServer(t)
	if err := g.Tool(Tool{Name: "read", Public: true, Description: "</script>", OutputSchema: Object{"type": "object", "required": []string{"value"}},
		Handle: func(*Call, Object) (Object, error) { return Object{"unpublished": "invalid-data"}, nil }}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(g.WebMCPScript(), "</script>") {
		t.Fatal("unsafe script")
	}
	out := request(g, "", `{"id":1,"jsonrpc":"2.0","method":"tools/call","params":{"name":"read"}}`).Body.String()
	if strings.Contains(out, "invalid-data") || !strings.Contains(out, "isError") {
		t.Fatal(out)
	}
}

func TestLivePluginRegistry(t *testing.T) {
	g := testServer(t)
	var wg sync.WaitGroup
	for i := 0; i < 48; i++ {
		wg.Go(func() {
			name := fmt.Sprintf("p%d", i)
			err := g.UseNamed(name, name, func(api PluginAPI) error {
				return api.Tool(Tool{Name: "info", Scopes: []string{"read"}, Handle: func(*Call, Object) (Object, error) { return Object{"ok": true}, nil }})
			})
			if err != nil {
				t.Error(err)
				return
			}
			g.Provider("tools").Get(name + "__info")["scopes"] = nil
			if len(g.Visible("tools", Principal{Anonymous: true})) != 0 {
				t.Error("scoped tool leaked")
			}
			response := request(g, "alice", fmt.Sprintf(`{"jsonrpc":"2.0","method":"tools/call","id":%d,"params":{"name":"%s__info","arguments":{}}}`, i, name))
			if !strings.Contains(response.Body.String(), `"structuredContent"`) {
				t.Error(response.Body.String())
			}
			if !g.Unregister("tools", name+"__info") {
				t.Error(name)
			}
		})
	}
	wg.Wait()
	if p := g.Provider("tools"); p.Size() != 0 || p.Revision() != 96 {
		t.Fatal(p.Size(), p.Revision())
	}
}

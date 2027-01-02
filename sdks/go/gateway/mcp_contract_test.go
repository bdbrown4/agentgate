package gateway

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestInvalidPromptArgumentsDoNotRunOptionalHandler(t *testing.T) {
	g := testServer(t)
	if err := g.Prompt(Prompt{Name: "menu", Get: func(*Call, Object) (Object, error) {
		t.Error("invalid arguments reached the prompt")
		return nil, nil
	}}); err != nil {
		t.Fatal(err)
	}
	body := `{"jsonrpc":"2.0","method":"prompts/get","id":7,"params":{"name":"menu","arguments":[]}}`
	if raw := request(g, "", body).Body.String(); !strings.Contains(raw, "-32602") {
		t.Fatal(raw)
	}
}

func TestModernResourcePromptSnapshots(t *testing.T) {
	g := testServer(t)
	cache := Object{"contents": []Object{{"text": "cached"}}, "_meta": Object{"host": true}}
	var prompts atomic.Int32
	if err := g.Resource(Resource{Name: "snapshot", URI: "local://one", Read: func(*Call, Object) (Object, error) { return cache, nil }}); err != nil {
		t.Fatal(err)
	}
	if err := g.Prompt(Prompt{Name: "start", Arguments: []Object{{"name": "topic", "required": true}}, Get: func(*Call, Object) (Object, error) { prompts.Add(1); return cache, nil }}); err != nil {
		t.Fatal(err)
	}
	body := `{"jsonrpc":"2.0","method":"prompts/get","id":1,"params":{"name":"start"}}`
	if raw := request(g, "", body).Body.String(); !strings.Contains(raw, "-32602") || prompts.Load() != 0 {
		t.Fatal(raw)
	}
	var wg sync.WaitGroup
	for i := range 64 {
		wg.Go(func() {
			method, key, name := "resources/read", "uri", "local://one"
			if i%2 == 1 {
				method, key, name = "prompts/get", "name", "start"
			}
			doc := Object{"jsonrpc": "2.0", "method": method, "id": i, "params": Object{key: name, "arguments": Object{"topic": "bread"}, "_meta": Object{versionKey: Current, capsKey: Object{}}}}
			r := httptest.NewRequest("POST", "https://example.org/mcp", bytes.NewReader(jsonBytes(doc)))
			r.Header.Set("Mcp-Method", method)
			r.Header.Set("Mcp-Name", name)
			r.Header.Set("Mcp-Protocol-Version", Current)
			w := httptest.NewRecorder()
			g.ServeHTTP(w, r)
			if !strings.Contains(w.Body.String(), infoKey) {
				t.Error(w.Body)
			}
		})
	}
	wg.Wait()
	if len(cache) != 2 || len(obj(cache["_meta"])) != 1 || prompts.Load() != 32 {
		t.Fatal("shared handler output mutated", cache, prompts.Load())
	}
}

// Approval providers can return the same cached notice on a retry.
type cachedNotice struct{ notice Object }

func (cachedNotice) Mount(*Gateway) error { return nil }

func (n cachedNotice) Authorize(*Call, Object, Object, Object, bool) (Object, error) {
	return n.notice, nil
}

func TestApprovalNoticeIsOwnedByProvider(t *testing.T) {
	notice := Object{
		"_meta":             Object{"host": true},
		"structuredContent": Object{"approval": Object{"status": "pending"}},
	}
	g, err := New(Options{Name: "bakery", URL: "https://example.org", Approvals: cachedNotice{notice}})
	if err != nil {
		t.Fatal(err)
	}
	if err := g.Tool(Tool{Name: "quote", Public: true, Handle: func(*Call, Object) (Object, error) {
		t.Error("pending approval must stop the handler")
		return nil, nil
	}}); err != nil {
		t.Fatal(err)
	}

	params := Object{"name": "quote", "_meta": Object{versionKey: Current, capsKey: Object{}}}
	doc := Object{"jsonrpc": "2.0", "method": "tools/call", "id": 1, "params": params}
	req := httptest.NewRequest("POST", "https://example.org/mcp", bytes.NewReader(jsonBytes(doc)))
	req.Header.Set("Mcp-Method", "tools/call")
	req.Header.Set("Mcp-Name", "quote")
	req.Header.Set("Mcp-Protocol-Version", Current)
	w := httptest.NewRecorder()
	g.ServeHTTP(w, req)
	modern := agentResult(t, w.Body.String())
	if !has(obj(modern["_meta"]), infoKey) || obj(modern["_meta"])["host"] != true {
		t.Fatal("missing gateway or provider metadata", modern)
	}
	if len(notice) != 2 || len(obj(notice["_meta"])) != 1 {
		t.Fatal("gateway mutated the approval provider's map", notice)
	}
	delete(params, "_meta")
	legacy := agentResult(t, request(g, "", string(jsonBytes(doc))).Body.String())
	if has(legacy, "resultType") || has(obj(legacy["_meta"]), infoKey) {
		t.Fatal("modern response metadata carried over to a legacy request", legacy)
	}
}

type plainWriter struct{ http.ResponseWriter }

func TestMCPProgressThroughBufferedMiddleware(t *testing.T) {
	g := testServer(t)
	if err := g.Tool(Tool{Name: "test", Public: true, Handle: func(c *Call, _ Object) (Object, error) {
		c.Progress(3, 0, "partial")
		c.Progress(4, 4, "final")
		return Object{"done": true}, nil
	}}); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "https://example.org/mcp", strings.NewReader(`{"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":"test","_meta":{"progressToken":"a"}}}`))
	r.Header.Add("Accept", "image/png")
	r.Header.Add("Accept", "text/event-stream")
	w := httptest.NewRecorder()
	g.ServeHTTP(plainWriter{w}, r)
	raw := w.Body.String()
	if !strings.Contains(raw, `"done":true`) || !strings.Contains(raw, "partial") || strings.Contains(raw, `"total":0`) || !strings.Contains(raw, `"total":4`) {
		t.Fatal(w.Code, raw)
	}
}
func TestRPCNumericIDs(t *testing.T) {
	g, err := New(Options{Name: "local", URL: "https://local.test", A2A: AgentOptions{OnMessage: func(*Call, Object) (Object, error) { return Object{"kind": "message"}, nil }}})
	if err != nil {
		t.Fatal(err)
	}
	const id = "1766650000123456789"
	for path, payload := range map[string]string{"/mcp": `{"jsonrpc":"2.0","id":` + id + `,"method":"ping"}`, "/a2a": `{"jsonrpc":"2.0","id":` + id + `,"method":"message/send","params":{"message":{"parts":[]}}}`} {
		r := httptest.NewRequest("POST", "https://local.test"+path, strings.NewReader(payload))
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if !strings.Contains(w.Body.String(), `"id":`+id) || !strings.Contains(w.Body.String(), `"result":`) {
			t.Fatal(w.Body)
		}
	}
	req := httptest.NewRequest("POST", "/", strings.NewReader(`{"method":"notifications/cancelled","params":{"requestId":`+id+`}}`))
	raw, err := decodeRequest(req)
	if err != nil || fmt.Sprint(obj(obj(raw)["params"])["requestId"]) != id {
		t.Fatal(raw, err)
	}
}
func TestMCPAuditAndPrivateErrors(t *testing.T) {
	var logs bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(previous)
	var audits []Object
	g, err := New(Options{Name: "test", URL: "https://example.org", OnEvent: func(v Object) {
		if v["type"] == "tool_call" {
			audits = append(audits, v)
		}
	}})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	for name, fn := range map[string]Handler{
		"broken":      func(*Call, Object) (Object, error) { return nil, errors.New("local service unavailable") },
		"panicking":   func(*Call, Object) (Object, error) { panic("local handler panic") },
		"interrupted": func(c *Call, _ Object) (Object, error) { close(started); <-c.Done(); return nil, c.Err() },
		"text":        func(*Call, Object) (Object, error) { return Object{"text": "Croûte & <bread>"}, nil },
	} {
		if err := g.Tool(Tool{Name: name, Public: true, Handle: fn}); err != nil {
			t.Fatal(err)
		}
	}
	body := func(name string) string {
		return fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"%s"}}`, name)
	}
	for _, name := range []string{"broken", "panicking"} {
		raw := request(g, "", body(name)).Body.String()
		if !strings.Contains(raw, "Tool failed") || strings.Contains(raw, "local") {
			t.Fatal(raw)
		}
	}
	if !strings.Contains(logs.String(), "local service unavailable") || !strings.Contains(logs.String(), "local handler panic") || !strings.Contains(logs.String(), "broken") {
		t.Fatal(logs.String())
	}
	result := agentResult(t, request(g, "", body("text")).Body.String())
	if text := str(obj(list(result["content"])[0])["text"]); !strings.Contains(text, "Croûte & <bread>") {
		t.Fatal(text)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		g.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(ctx, "POST", "https://example.org/mcp", strings.NewReader(body("interrupted"))))
	}()
	select {
	case <-started:
		cancel()
	case <-time.After(2 * time.Second):
		t.Fatal("missing tool")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("hung handler")
	}
	if len(audits) != 4 || audits[3]["cancelled"] != true || audits[3]["ok"] != false {
		t.Fatal(audits)
	}
}

type readyStream struct {
	*httptest.ResponseRecorder
	start chan struct{}
	once  sync.Once
}

func (w *readyStream) Flush() { w.ResponseRecorder.Flush(); w.once.Do(func() { close(w.start) }) }
func TestMCPSessionIsolationAndShutdown(t *testing.T) {
	g, err := New(Options{Name: "local", URL: "https://example.org", MaxSessions: 3, MaxSessionsPerPrincipal: 2})
	if err != nil {
		t.Fatal(err)
	}
	start := func(p Principal) string { id, _ := g.MCP.start(p, "2025-11-25"); return id }
	a, b := start(anonymous("")), start(anonymous(""))
	if a == "" || b == "" {
		t.Fatal("no session")
	}
	if row := g.MCP.find(a, anonymous(a)); row != nil {
		g.MCP.release(row)
	} else {
		t.Fatal("missing session")
	}
	if start(anonymous("")) == "" || g.MCP.find(b, anonymous(b)) != nil {
		t.Fatal("wrong LRU eviction")
	}
	if start(agentAlice) == "" || start(Principal{ID: "other"}) != "" {
		t.Fatal("global cap allowed another principal to evict")
	}
	if len(g.MCP.IDs()) != 3 {
		t.Fatal(g.MCP.IDs())
	}
	w := &readyStream{ResponseRecorder: httptest.NewRecorder(), start: make(chan struct{})}
	r := httptest.NewRequest("GET", "https://example.org/mcp", nil)
	r.Header.Set("Mcp-Session-Id", a)
	r.Header.Add("Accept", "application/json")
	r.Header.Add("Accept", "text/event-stream")
	done := make(chan struct{})
	go func() { defer close(done); g.ServeHTTP(w, r) }()
	select {
	case <-w.start:
	case <-done:
		t.Fatal(w.Code, w.Body)
	case <-time.After(2 * time.Second):
		t.Fatal("stream unavailable")
	}
	g.MCP.Shutdown()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown hung")
	}
	if start(agentAlice) != "" || len(g.MCP.IDs()) != 0 {
		t.Fatal("reopened after shutdown")
	}
}

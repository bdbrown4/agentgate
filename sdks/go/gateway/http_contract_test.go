package gateway

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

func TestBatchChargedBeforeDispatch(t *testing.T) {
	for _, shared := range []bool{false, true} {
		for _, size := range []int{1, 2, 3, 257} {
			t.Run(fmt.Sprintf("shared-%t-size-%d", shared, size), func(t *testing.T) {
				var store state.Store
				if shared {
					mem := state.NewMemoryStore()
					defer mem.Dispose()
					store = mem
				}
				limit, err := NewRateLimiter(RateLimitOptions{Max: 2, Store: store, Window: time.Hour})
				if err != nil {
					t.Fatal(err)
				}
				g, err := New(Options{Name: "local", URL: "https://example.org", RateLimit: limit})
				if err != nil {
					t.Fatal(err)
				}
				var calls atomic.Int32
				if err = g.Tool(Tool{Name: "safe", Public: true, Handle: func(c *Call, o Object) (Object, error) { calls.Add(1); return Object{"value": true}, nil }}); err != nil {
					t.Fatal(err)
				}
				entry := `{"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":"safe"}}`
				batch := "[" + entry + strings.Repeat(","+entry, size-1) + "]"
				w := request(g, "", batch)
				switch {
				case size <= 2:
					if w.Code != 200 || int(calls.Load()) != size || w.Header().Get("X-RateLimit-Remaining") != fmt.Sprint(2-size) {
						t.Fatal(w.Code, w.Header(), calls.Load())
					}
				case size > 256:
					if calls.Load() != 0 || !strings.Contains(w.Body.String(), "-32600") {
						t.Fatal("oversized batch executed")
					}
				default:
					if w.Code != 429 || calls.Load() != 0 {
						t.Fatal(w.Code, calls.Load())
					}
				}
			})
		}
	}
}

type stalledCounter struct {
	state.Store
	started atomic.Int32
	wait    chan struct{}
}

func (s *stalledCounter) Incr(context.Context, string, time.Duration) (int64, error) {
	s.started.Add(1)
	<-s.wait
	return 1, nil
}

func TestSlowQuotaStoreAndHealth(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store := &stalledCounter{wait: make(chan struct{})}
		defer close(store.wait)
		limit, _ := NewRateLimiter(RateLimitOptions{Store: store, Max: 1})
		g, err := New(Options{Name: "local", URL: "https://local.test", RateLimit: limit})
		if err != nil {
			t.Fatal(err)
		}
		for i, path := range []string{"/health", CatalogPath, CatalogPath, "/health"} {
			w := httptest.NewRecorder()
			start := time.Now()
			g.ServeHTTP(w, httptest.NewRequest("GET", "https://local.test"+path, nil))
			if path == "/health" {
				if time.Since(start) != 0 || w.Code != 200 || w.Header().Get("X-RateLimit-Limit") != "" {
					t.Fatal(w.Code, w.Header())
				}
			} else if time.Since(start) != 500*time.Millisecond || (i == 1 && w.Code != 200) || (i == 2 && w.Code != 429) {
				t.Fatal(time.Since(start), w.Code)
			}
		}
		if store.started.Load() != 2 {
			t.Fatal("health waited on quota")
		}
	})
}
func TestProxyAddressAndPublicDocuments(t *testing.T) {
	limit, _ := NewRateLimiter(RateLimitOptions{Max: 1, TrustProxy: true})
	g, err := New(Options{Name: "local", URL: "https://local.test", RateLimit: limit})
	if err != nil {
		t.Fatal(err)
	}
	serve, err := g.PublicDocumentHandler(PublicDocumentOptions{Documents: []string{"catalog"}})
	if err != nil {
		t.Fatal(err)
	}
	for i, ip := range []string{"192.0.2.1:2345", "[::ffff:192.0.2.1]:9999", "192.0.2.2:2345", "192.0.2.2"} {
		r := httptest.NewRequest("GET", "https://local.test"+CatalogPath, nil)
		r.Header.Set("X-Forwarded-For", "ignored, "+ip)
		w := httptest.NewRecorder()
		if !serve(w, r) || w.Code != []int{200, 429, 200, 429}[i] {
			t.Fatal(ip, w.Code, w.Body)
		}
	}
	for _, addr := range []string{"[::ffff:192.0.2.3]:123", "192.0.2.3:8080"} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = addr
		if limit.address(r) != "ip:192.0.2.3" {
			t.Fatal(limit.address(r))
		}
	}
}

type brokenReader struct{ err error }

func TestIDNSite(t *testing.T) {
	for _, site := range []string{"https://bücher.example", "https://xn--bcher-kva.example"} {
		g, err := New(Options{Name: "Books", URL: site})
		if err != nil {
			t.Fatal(err)
		}
		if g.Absolute("/mcp") != "https://xn--bcher-kva.example/mcp" {
			t.Fatal(g.Absolute("/mcp"))
		}
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", g.Absolute("/mcp"), strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
		r.Header.Set("Origin", "https://xn--bcher-kva.example")
		g.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}

func TestPreserveMiddlewareVary(t *testing.T) {
	g := testServer(t)
	if err := g.Route("GET", "/custom", false, func(w http.ResponseWriter, r *http.Request, _ Principal) {
		w.Header().Set("Vary", "Accept")
		w.Header().Add("Vary", "Accept-Language")
		switch r.URL.RawQuery {
		case "header":
			w.WriteHeader(200)
		case "write":
			_, _ = w.Write([]byte("ok"))
		case "flush":
			_ = http.NewResponseController(w).Flush()
		}
	}); err != nil {
		t.Fatal(err)
	}
	serve, err := g.PublicDocumentHandler(PublicDocumentOptions{Documents: []string{"catalog"}})
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/custom", "/custom?header", "/custom?write", "/custom?flush", "/mcp", CatalogPath} {
		for _, wildcard := range []bool{false, true} {
			w := httptest.NewRecorder()
			w.Header().Add("Vary", "Accept-Encoding")
			w.Header().Add("Vary", "X-Region")
			if wildcard {
				w.Header().Add("Vary", "*")
			}
			r := httptest.NewRequest("GET", "https://example.org"+path, nil)
			if !serve(w, r) {
				g.ServeHTTP(w, r)
			}
			s := w.Result().Header.Get("Vary")
			if wildcard {
				if s != "*" {
					t.Fatal(path, s)
				}
				continue
			}
			expected := "Origin, Accept-Encoding, X-Region"
			if strings.HasPrefix(path, "/custom") {
				expected += ", Accept, Accept-Language"
			}
			if MergeVary(s, expected) != s {
				t.Fatal(path, s)
			}
		}
	}
}

func TestRouteFailureHeadersAndStream(t *testing.T) {
	for _, started := range []bool{false, true} {
		var audit Object
		g, err := New(Options{Name: "Test", URL: "https://example.org", OnEvent: func(e Object) {
			if e["type"] == "request" {
				audit = e
			}
		}})
		if err != nil {
			t.Fatal(err)
		}
		keys := []string{"Expires", "ETag", "Last-Modified", "Content-Length", "Content-Encoding", "Set-Cookie"}
		if err := g.Route("GET", "/file", false, func(w http.ResponseWriter, r *http.Request, _ Principal) {
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set("Cache-Control", "public")
			for _, k := range keys {
				w.Header().Set(k, "123")
			}
			if started {
				_, _ = w.Write([]byte("partial"))
			}
			panic("internal failure")
		}); err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		outcome := func() (v any) {
			defer func() { v = recover() }()
			g.ServeHTTP(w, httptest.NewRequest("GET", "https://example.org/file", nil))
			return nil
		}()
		if audit["status"] != 500 {
			t.Fatal(audit)
		}
		if started {
			if outcome != http.ErrAbortHandler || w.Body.String() != "partial" {
				t.Fatal(outcome, w.Body)
			}
			continue
		}
		if outcome != nil || w.Code != 500 || w.Header().Get("Cache-Control") != "no-store" || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") {
			t.Fatal(w.Code, w.Header())
		}
		for _, k := range keys {
			if w.Header().Get(k) != "" {
				t.Fatal(k, w.Header())
			}
		}
	}
}

func (r brokenReader) Read([]byte) (int, error) { return 0, r.err }
func TestHTTPBodyAndRepeatedHeaders(t *testing.T) {
	g := testServer(t)
	for code, reader := range map[int]io.Reader{400: brokenReader{io.ErrUnexpectedEOF}, 408: brokenReader{context.DeadlineExceeded}, 413: strings.NewReader(strings.Repeat("x", (1<<20)+1))} {
		w := httptest.NewRecorder()
		g.ServeHTTP(w, httptest.NewRequest("POST", "https://example.org/mcp", reader))
		if w.Code != code {
			t.Fatal(w.Code, w.Body)
		}
	}
	for _, name := range []string{"Mcp-Protocol-Version", "Mcp-Method", "Mcp-Name"} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "https://example.org/mcp", nil)
		r.Header.Add(name, "A")
		r.Header.Add(name, "B")
		g.ServeHTTP(w, r)
		if w.Code != 400 {
			t.Fatal(name, w.Code)
		}
	}
}

func TestDiscoveryURLsAndNegotiation(t *testing.T) {
	for _, bad := range []string{"ftp://local.test/tool", "bad address", "https://user@local.test/"} {
		if _, err := New(Options{Name: "Local", URL: "https://local.test", ServerCardURL: bad}); err == nil {
			t.Fatal(bad)
		}
	}
	auth, _ := NewOAuthServer(OAuthOptions{})
	g, err := New(Options{Name: "Local", URL: "https://LOCAL.test:443/", BasePath: "/api", OAuth: auth, Guides: Guides{Agents: true}, ServerCardURL: "connections.json"})
	if err != nil {
		t.Fatal(err)
	}
	if g.MCPServerCardURL() != "https://local.test/api/connections.json" || auth.Issuer() != "https://LOCAL.test:443/api" {
		t.Fatal(g.MCPServerCardURL(), auth.Issuer())
	}
	if !strings.Contains(g.AgentsPage(), `name="description" content="Agent guide for Local."`) {
		t.Fatal("missing description")
	}
	for _, raw := range []string{"/inside/..//other.test", "/.//other.test/x.md"} {
		if href, err := g.pageURL(raw, false); err == nil && strings.HasPrefix(href, "//") {
			t.Fatal(href)
		}
	}
	r := httptest.NewRequest("GET", "https://local.test/api/agents", nil)
	r.Header.Add("Accept", "application/pdf")
	r.Header.Add("Accept", "text/markdown")
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	if !strings.HasPrefix(w.Header().Get("Content-Type"), "text/markdown") {
		t.Fatal(w.Header())
	}
	ok, err := NegotiateMarkdown(httptest.NewRecorder(), r, func(*http.Request) (*string, error) { s := "yes"; return &s, nil }, nil)
	if !ok || err != nil {
		t.Fatal(ok, err)
	}
}
func TestMatchesAllRouteMethods(t *testing.T) {
	g := testServer(t)
	for _, verb := range []string{"PUT", "PATCH", "HEAD"} {
		path := "/" + strings.ToLower(verb)
		if err := g.Route(verb, path+"/*", false, func(http.ResponseWriter, *http.Request, Principal) {}); err != nil {
			t.Fatal(err)
		}
		if !g.MatchesPath(path + "/one?key=1") {
			t.Fatal(verb)
		}
	}
}

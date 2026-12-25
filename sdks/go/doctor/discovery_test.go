package doctor

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func requireFinding(t *testing.T, r *Report, id, status string) {
	t.Helper()
	for _, c := range r.Checks {
		if c.ID == id && c.Status == status {
			return
		}
	}
	t.Fatalf("missing %s=%s in %#v", id, status, r.Checks)
}

func TestRedirectedDocumentsPreserveQueriesAndResolveLocally(t *testing.T) {
	var mu sync.Mutex
	requests := map[string]int{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		requests[r.Method+" "+r.RequestURI]++
		mu.Unlock()
		send := func(media, body string) { w.Header().Set("Content-Type", media); _, _ = w.Write([]byte(body)) }
		switch r.RequestURI {
		case "/shop":
			http.Redirect(w, r, "/en/?lang=en#fragment", 302)
		case "/en/?lang=en":
			w.Header().Set("Content-Type", "text/html; charset=iso-8859-1")
			w.Header().Set("Content-Encoding", "gzip")
			z := gzip.NewWriter(w)
			_, _ = z.Write([]byte("<html><head><link rel=ai-catalog href='./catalog'></head><body>Caf\xe9" +
				`<a href="https://elsewhere.invalid/llms.txt">Outside</a><a href="llms.txt#start">Read</a>` +
				`<a href="/docs/mcp">Documentation</a></body></html>`))
			_ = z.Close()
		case "/en/llms.txt":
			send("text/markdown", "# Guide")
		case "/en/catalog":
			http.Redirect(w, r, "../inventory/current.json?v=1", 302)
		case "/inventory/current.json?v=1":
			send("application/ai-catalog+json", `{"entries":[{"url":"menu.md?v=2#section","type":"text/markdown"},{"url":"card.json","type":"application/mcp-server-card+json"}]}`)
		case "/inventory/menu.md?v=2":
			send("text/markdown", "# Menu")
		case "/inventory/card.json":
			http.Redirect(w, r, "./cards/latest", 302)
		case "/inventory/cards/latest":
			send(connectionMedia, `{"remotes":[{"type":"streamable-http","url":"../rpc?x=1#setup"}]}`)
		case "/inventory/rpc?x=1":
			http.Redirect(w, r, "rpc/?x=1", 307)
		case "/inventory/rpc/?x=1":
			if r.Method == "GET" {
				send("text/plain", "Use POST")
				return
			}
			var msg object
			if err := json.NewDecoder(r.Body).Decode(&msg); err != nil {
				t.Error(err)
				return
			}
			result := `{"supportedVersions":["2026-07-28"],"capabilities":{"tools":{}}}`
			switch msg["method"] {
			case "server/discover":
			case "tools/list":
				result = `{"ttlMs":0,"cacheScope":"private","tools":[]}`
			default:
				t.Error("unexpected method", msg["method"])
			}
			send("application/json", fmt.Sprintf(`{"id":%v,"jsonrpc":"2.0","result":%s}`, msg["id"], result))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	r, err := Check(t.Context(), server.URL+"/shop", SiteOptions{Disable: []string{"guides", "a2a"}})
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if !r.OK || requests["GET /en/llms.txt"] != 1 || requests["GET /inventory/menu.md?v=2"] != 1 ||
		requests["POST /inventory/rpc/?x=1"] != 2 || requests["GET /docs/mcp"] != 0 || requests["GET /mcp"] != 0 {
		t.Fatalf("unexpected traffic %#v, checks %#v", requests, r.Checks)
	}
	requireFinding(t, r, "mcp.handshake", "pass")
	requireFinding(t, r, "mcp.connection-card", "pass")
	b, _ := json.Marshal(r)
	if strings.Contains(string(b), "x=1") || strings.Contains(string(b), "lang=en") {
		t.Fatal("discovered query parameters leaked in report")
	}
}

func TestHTMLDecodingIsBoundedAndJSONStaysStrict(t *testing.T) {
	for _, tc := range []struct {
		mime, body, want string
		compressed       bool
	}{
		{"text/html; charset=iso-8859-1", "Caf\xe9", "Café", false},
		{"text/html; charset=utf-8", "Caf\xe9", "Caf�", false},
		{"text/html", "Café", "Café", true},
		{"text/html", strings.Repeat("a", 1025), "", true},
		{"application/json", "{\"invalid\":\"\xe9\"}", "", true},
	} {
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", tc.mime)
			if tc.compressed {
				w.Header().Set("Content-Encoding", "gzip")
				z := gzip.NewWriter(w)
				_, _ = z.Write([]byte(tc.body))
				_ = z.Close()
			} else {
				_, _ = w.Write([]byte(tc.body))
			}
		}))
		s := newSite(t.Context(), ts.URL, SiteOptions{Options: Options{Timeout: time.Second}, MaxResponseBytes: 1024}, http.Header{})
		p, err := s.fetch(ts.URL, "GET", nil, false, false, nil, 0)
		ts.Close()
		if tc.want != "" && (err != nil || string(p.body) != tc.want) || tc.want == "" && !errors.Is(err, errProtocol) {
			t.Fatalf("wrong decoding %q: %q %v", tc.mime, p.body, err)
		}
	}
}

func TestLinkPriorityAndStaticDiscovery(t *testing.T) {
	base := "https://shop.example/en/"
	for _, tc := range []struct{ markup, rel, suffix, want string }{
		{`<a href="/docs/mcp"></a><link rel=mcp href="rpc?a=1#help">`, "mcp", "/mcp", base + "rpc?a=1"},
		{`<a href="/docs/mcp"></a><a href="mcp">Tools</a>`, "mcp", "/mcp", base + "mcp"},
		{`<a href="/docs/mcp"></a><a href="/mcp">Tools</a>`, "mcp", "/mcp", "https://shop.example/mcp"},
		{`<a href="./api/mcp">API</a>`, "mcp", "/mcp", base + "api/mcp"},
		{`<a href="https://other.example/mcp"></a><a href="mcp"></a>`, "mcp", "/mcp", base + "mcp"},
		{`<a href="https://other.example/mcp"></a>`, "mcp", "/mcp", "https://other.example/mcp"},
		{`<a href="https://other.example/agents"></a><a href="agents#details"></a>`, "", "/agents", base + "agents"},
		{`<noscript><a href="api/mcp">hidden</a></noscript>`, "mcp", "/mcp", base + "api/mcp"},
		{`<div hidden><a href="mcp">hidden</a></div>`, "mcp", "/mcp", base + "mcp"},
		{`<template><a href="mcp"></a></template><script>"<a href='mcp'>"</script><style><a href='mcp'></style>`, "mcp", "/mcp", ""},
	} {
		d := parse(page{address: base, body: []byte(tc.markup)})
		if got := d.find(tc.rel, tc.suffix, "").href; got != tc.want || strings.Contains(d.text, "hidden") {
			t.Errorf("markup %q produced %q and text %q, want %q", tc.markup, got, d.text, tc.want)
		}
	}
}

func TestPageDirectoryMCPAndBrokenLocalTarget(t *testing.T) {
	for _, markup := range []string{
		"<html></html>",
		`<a href="mcp">Tools</a>`,
		`<a href="https://foreign.invalid/mcp"></a><link rel=mcp href="./mcp">`,
	} {
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/shop/":
				w.Header().Set("Content-Type", "text/html")
				_, _ = w.Write([]byte(markup))
			case "/shop/mcp":
				if r.Method == "POST" {
					http.Error(w, "Unavailable", 500)
				} else {
					w.WriteHeader(200)
				}
			default:
				http.NotFound(w, r)
			}
		}))
		r, err := Check(t.Context(), ts.URL+"/shop/", SiteOptions{Disable: []string{"a2a", "aiCatalog", "guides", "llmsTxt"}})
		ts.Close()
		if err != nil || r.OK || r.Incomplete {
			t.Fatalf("failed to probe the local endpoint: %v %#v", err, r)
		}
		requireFinding(t, r, "mcp.handshake", "fail")
	}
}

func TestLargeCatalogIsAPartialCheck(t *testing.T) {
	entries := make([]any, 65)
	for i := range entries {
		entries[i] = object{"type": "text/markdown", "data": "guide"}
	}
	entries[64] = object{"type": "application/mcp-server-card+json", "url": "/unrequested"}
	ctx, done, r, err := (&Options{}).init(t.Context(), "http", time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("unreviewed entry was fetched")
		http.NotFound(w, r)
	}))
	defer ts.Close()
	s := newSite(ctx, ts.URL, SiteOptions{}, http.Header{})
	catalog := object{"entries": entries}
	s.checkEntries(r, catalog, s.base)
	requireFinding(t, r, "catalog.limit", "warn")
	if !r.OK || len(catalogCards(catalog)) != 0 {
		t.Fatal("unchecked entry counted")
	}
}

func TestStorefrontUsesNamesAndWordBoundaries(t *testing.T) {
	for _, tc := range []struct{ name, visible, want string }{
		{"Ham", "Champagne", "warn"}, {"Bread Rolls", "Bread\n  Rolls", "pass"},
		{"Bread (2+)", "Bread (2+)", "pass"}, {"Café", "CAFÉ", "pass"},
	} {
		d := parse(page{address: "https://shop.example", body: []byte(`<script type="application/ld+json; charset=utf-8">{"@type":"Product","name":"` + tc.name + `"}</script>` + tc.visible)})
		_, done, r, err := (&Options{}).init(t.Context(), "http", time.Second)
		if err != nil {
			t.Fatal(err)
		}
		d.storefront(r, tc.visible, false)
		done()
		requireFinding(t, r, "storefront.catalog", "pass")
		requireFinding(t, r, "storefront.text", tc.want)
		requireFinding(t, r, "storefront.markdown", tc.want)
	}
}

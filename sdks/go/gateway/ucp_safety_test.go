package gateway

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

const testPlatform = "https://buyer.example/.well-known/ucp"

func catalogForTest(t *testing.T, catalog UCPCatalog) *UCPGateway {
	t.Helper()
	g, err := NewUCPGateway(UCPOptions{Site: "https://shop.example", Platforms: Object{testPlatform: UCPCatalogPlatform()}, Catalog: catalog})
	if err != nil {
		t.Fatal(err)
	}
	return g
}

func catalogRequestForTest(body string) *http.Request {
	r := httptest.NewRequest("POST", "https://shop.example/ucp/catalog/search", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Ucp-Agent", `profile="`+testPlatform+`"`)
	r.Header.Set("Request-Id", "36da7511-0286-47b0-a3d1-5c08a7703ec0")
	return r
}

type deadlineRecorder struct {
	*httptest.ResponseRecorder
	deadline time.Time
}

func (w *deadlineRecorder) SetReadDeadline(d time.Time) error { w.deadline = d; return nil }

type stalledRead struct{}

func (stalledRead) Read([]byte) (int, error) { return 0, context.DeadlineExceeded }

func TestUCPReadDeadlineAndUnambiguousRequests(t *testing.T) {
	calls := 0
	g := catalogForTest(t, func(context.Context, Object) ([]Object, error) { calls++; return []Object{}, nil })
	for _, tc := range []struct {
		reader io.Reader
		status int
		clear  bool
	}{
		{stalledRead{}, 408, false},
		{io.MultiReader(strings.NewReader("{"), stalledRead{}), 408, false},
		{strings.NewReader(strings.Repeat(" ", ucpLimit+1)), 413, false},
		{strings.NewReader(`{"query":"\ud800"}`), 400, true},
		{strings.NewReader(`{"query":"foo"}`), 200, true},
	} {
		w := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
		r := catalogRequestForTest("")
		r.Body = io.NopCloser(tc.reader)
		r.ContentLength = -1
		g.ServeHTTP(w, r)
		if w.Code != tc.status || w.deadline.IsZero() != tc.clear {
			t.Errorf("status %d, deadline %v, expected %d, clear %v: %s", w.Code, w.deadline, tc.status, tc.clear, w.Body)
		}
	}
	if calls != 1 {
		t.Fatalf("merchant ran %d times", calls)
	}
}

func TestUCPMerchantPanicIsMaskedOnBothTransports(t *testing.T) {
	calls := 0
	g := catalogForTest(t, func(context.Context, Object) ([]Object, error) { calls++; panic("private callback detail") })
	for _, mcp := range []bool{false, true} {
		r := catalogRequestForTest(`{"query":"bread"}`)
		status := 500
		if mcp {
			status = 200
			r = httptest.NewRequest("POST", "https://shop.example/ucp/mcp", strings.NewReader(
				`{"id":1,"jsonrpc":"2.0","method":"tools/call","params":{"name":"search_catalog","arguments":{"catalog":{"query":"bread"},"meta":{"ucp-agent":{"profile":"`+testPlatform+`"}}}}}`))
			r.Header.Set("Accept", "application/json")
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		body := w.Body.String()
		if w.Code != status || !strings.Contains(body, "internal_error") || strings.Contains(body, "private callback detail") {
			t.Fatalf("mcp=%v: %d %s", mcp, w.Code, body)
		}
	}
	if calls != 2 {
		t.Fatalf("expected two merchant callbacks, got %d", calls)
	}
}

func TestUCPProductBudgetMatchesWireBytes(t *testing.T) {
	product := Object{"id": "loaf", "title": "A & B", "description": strings.Repeat("<>&", 5000) + "\u2028"}
	variants := make([]Object, 250)
	for i := range variants {
		variants[i] = Object{"id": strconv.Itoa(i), "title": "small", "currency": "USD", "amount": 150, "available": true}
	}
	product["variants"] = variants
	product = clone(product)
	out, size, err := ucpProject(product, variants, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	ucpReply(w, 200, out, "")
	if size != w.Body.Len() || size > ucpMaxProduct || !strings.Contains(w.Body.String(), "A & B") {
		t.Fatalf("accounted %d, encoded %d", size, w.Body.Len())
	}
	product["description"] = strings.Repeat("\u2028", 16000)
	if _, _, err := ucpProject(product, variants, nil, nil); err == nil {
		t.Fatal("accepted product over wire byte budget")
	}
}

func TestUCPPriceFilterAcrossCurrencies(t *testing.T) {
	empty := catalogForTest(t, func(context.Context, Object) ([]Object, error) { return []Object{}, nil })
	w := httptest.NewRecorder()
	empty.ServeHTTP(w, catalogRequestForTest(`{"context":{"currency":"USD"},"filters":{"price":{"max":200}}}`))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"total_count":0`) {
		t.Fatalf("empty search result should not imply an unsupported currency: %s", w.Body)
	}
	product := func(currency string) Object {
		return Object{"id": currency, "title": "bread", "variants": []Object{
			{"id": currency + "-item", "title": "one", "amount": 100, "currency": currency, "available": true},
		}}
	}
	for _, products := range [][]Object{{product("USD"), product("CAD")}, {product("CAD"), product("USD")}} {
		g := catalogForTest(t, func(context.Context, Object) ([]Object, error) { return products, nil })
		for _, tc := range []struct {
			currency           string
			max, count, status int
		}{{"USD", 200, 1, 200}, {"USD", 10, 0, 200}, {"EUR", 200, 0, 400}} {
			body := responseJSON(Object{"context": Object{"currency": tc.currency}, "filters": Object{"price": Object{"max": tc.max}}})
			w := httptest.NewRecorder()
			g.ServeHTTP(w, catalogRequestForTest(string(body)))
			var out Object
			if json.Unmarshal(w.Body.Bytes(), &out) != nil || w.Code != tc.status || len(list(out["products"])) != tc.count {
				t.Fatalf("filter %s: %d %s", body, w.Code, w.Body)
			}
			if tc.count > 0 && obj(list(out["products"])[0])["id"] != tc.currency {
				t.Fatalf("wrong product: %s", w.Body)
			}
		}
	}
}

func TestUCPHandoffURLIsLimitedToConfiguredOrigin(t *testing.T) {
	for _, site := range []string{"http://localhost:8000", "http://127.0.0.1:5000", "http://[::1]:5050", "https://shop.example"} {
		g := &UCPGateway{site: ucpSite(site)}
		for _, tc := range []struct {
			handoff string
			nested  bool
			valid   bool
		}{{site + "/review?mode=checkout", false, true},
			{"http://elsewhere.example/checkout", false, false}, {"http://localhost:57/review", false, false},
			{strings.Replace(site, "://", "://user@", 1) + "/cart", false, false}, {site + "/bad path", false, false},
			{site + "/ok", true, false}} {
			response := Object{"continue_url": tc.handoff, "status": "requires_escalation", "totals": []Object{{"type": "total", "amount": 100}}}
			if tc.nested {
				response["other"] = Object{"continue_url": "http://localhost:8000/other"}
			}
			_, err := g.checkMerchant(response, Object{"type": "object"}, &UCPRequest{Operation: "create_checkout"}, nil)
			if (err == nil) != tc.valid {
				t.Errorf("site=%q, handoff %#v, err=%v", site, tc, err)
			}
		}
	}
}

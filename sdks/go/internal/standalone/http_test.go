package standalone

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

type catalogTransport struct{ path string }

func (s *catalogTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	s.path = req.URL.EscapedPath()
	return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"ok":true}`))}, nil
}

func TestOpenAPIPathDigitsAndStableOrder(t *testing.T) {
	const doc = `{"openapi":"3.1.0","paths":{"/a/{id}":{"get":{"operationId":"lookup","parameters":[{"name":"id","in":"path","schema":{"type":"integer"}}]}},"/menu":{"get":{"operationId":"menu"}}}}`
	flow, err := jsonwire.StrictObject([]byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	timeout := 5000
	tr := new(catalogTransport)
	d := new(decoder)
	tool, err := d.apiTool(flow, ag.FederationSource{URL: "https://upstream.invalid", Namespace: "sample", Transport: tr, TimeoutMS: &timeout}, "lookup", ag.FederatedTool{Public: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range []any{1000000, int64(1000000), float64(1000000)} {
		tr.path = ""
		res, err := tool.Handle(&ag.Call{Context: t.Context()}, object{"id": n})
		if err != nil || res["isError"] == true || tr.path != "/a/1000000" {
			t.Fatal(n, err, tr.path, res)
		}
	}
	for _, n := range []any{1e21, int64(1<<53 + 1), "a+b", "..", "1e+06"} {
		tr.path = ""
		res, err := tool.Handle(&ag.Call{Context: t.Context()}, object{"id": n})
		if err != nil || res["isError"] != true || tr.path != "" {
			t.Fatal(n, err, tr.path, res)
		}
	}
	dir := t.TempDir()
	cfg := filepath.Join(dir, "gateway.json")
	const config = `{"version":1,"site":{"name":"Local","url":"https://local.test"},"openapi":[{"namespace":"sample","url":"https://peer.test","document":"store.json","operations":{"menu":{"public":true},"lookup":{"public":true}}}]}`
	if err = os.WriteFile(cfg, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "store.json"), []byte(doc), 0600); err != nil {
		t.Fatal(err)
	}
	for range 12 {
		plan, err := Load(cfg, true)
		if err != nil {
			t.Fatal(err)
		}
		if len(plan.tools) != 2 || plan.tools[0].Name != "sample__lookup" || plan.tools[1].Name != "sample__menu" {
			t.Fatal("unstable tool order")
		}
	}
}

func TestConnectTrustProxyAndLocalhost(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "gateway.json")
	config := `{"version":1,"site":{"name":"Local","url":"https://local.test"},"rateLimit":{"max":1,"trustProxy":true},"mcp":[{"namespace":"sample","url":"https://peer.test/mcp","tools":{"lookup":{"public":true}}}]}`
	if err := os.WriteFile(path, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	plan, err := Load(path, true)
	if err != nil {
		t.Fatal(err)
	}
	options := plan.options
	localListener(&options, "127.0.0.1", 8899)
	g, err := ag.New(options)
	if err != nil {
		t.Fatal(err)
	}
	for i, ip := range []string{"192.0.2.1", "192.0.2.1", "192.0.2.2"} {
		r := httptest.NewRequest("POST", "http://localhost:8899/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
		r.Header.Set("Origin", "http://localhost:8899")
		r.Header.Set("X-Forwarded-For", ip)
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != []int{200, 429, 200}[i] {
			t.Fatal(w.Code, w.Body)
		}
	}
	if err := os.WriteFile(path, []byte(strings.Replace(config, `"trustProxy":true`, `"trustProxy":"yes"`, 1)), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = Load(path, true); err == nil {
		t.Fatal("wrong proxy type accepted")
	}
}

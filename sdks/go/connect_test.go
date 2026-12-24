package connect

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/jsonschema-go/jsonschema"
)

func ping(context.Context, struct{}) (map[string]bool, error) {
	return map[string]bool{"ok": true}, nil
}

func TestExplicitSchemaStillRequiresPolicyAndObject(t *testing.T) {
	s, err := New("store", "AGENTGATE_TEST_TOKEN")
	if err != nil {
		t.Fatal(err)
	}
	for _, schema := range []*jsonschema.Schema{nil, {Type: "array"}} {
		if AddToolWithInputSchema(s, "ping", "Ping", Policy{Public: true}, schema, ping) == nil {
			t.Fatal("expected object schema")
		}
	}
	schema := &jsonschema.Schema{Type: "object"}
	if AddToolWithInputSchema(s, "ping", "Ping", Policy{}, schema, ping) == nil {
		t.Fatal("missing policy")
	}
	if err := AddToolWithInputSchema(s, "ping", "Ping", Policy{Public: true}, schema, ping); err != nil {
		t.Fatal(err)
	}
}

func TestPolicyAndLifecycle(t *testing.T) {
	const env = "AGENTGATE_TEST_TOKEN"
	t.Setenv(env, "")
	for _, bad := range []string{"", ".", "a__b", strings.Repeat("x", 49)} {
		if _, err := New(bad, env); err == nil {
			t.Fatal(bad)
		}
	}
	if _, err := New("store", "PATH"); err == nil {
		t.Fatal("arbitrary env")
	}
	s, err := New("store", env)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Source(8001); err == nil {
		t.Fatal("empty")
	}
	for _, p := range []Policy{{}, {Public: true, Scopes: []string{}}, {Scopes: []string{}},
		{Scopes: []string{"*"}}, {Scopes: []string{"x", "x"}}, {Public: true, Scopes: []string{"a"}}} {
		if AddTool(s, "ping", "", p, ping) == nil {
			t.Fatal(p)
		}
	}
	p := Policy{Scopes: []string{"read"}, ReadOnly: true}
	if err := AddTool(s, "ping", "", p, ping); err != nil {
		t.Fatal(err)
	}
	p.Scopes[0] = "changed"
	if AddTool(s, "ping", "", p, ping) == nil {
		t.Fatal("duplicate")
	}
	if _, err := s.Handler(); err == nil {
		t.Fatal("missing token")
	}
	if _, err := s.Source(0); err == nil {
		t.Fatal("port")
	}
	src, err := s.Source(8001)
	if err != nil || strings.Contains(string(src), "changed") || !strings.Contains(string(src), "readOnlyHint") {
		t.Fatal("source")
	}
	if AddTool(s, "late", "", p, ping) == nil {
		t.Fatal("sealed")
	}
}

func TestServiceBoundary(t *testing.T) {
	const env = "AGENTGATE_TEST_TOKEN"
	key := strings.Repeat("x", 40)
	t.Setenv(env, key)
	s, _ := New("store", env)
	if err := AddTool(s, "ping", "", Policy{Public: true}, ping); err != nil {
		t.Fatal(err)
	}
	h, err := s.Handler()
	if err != nil {
		t.Fatal(err)
	}
	src, err := s.Source(8001)
	if err != nil || strings.Contains(string(src), key) {
		t.Fatal("secret")
	}
	for _, tc := range []struct {
		count  int
		origin bool
		status int
	}{{0, false, 401}, {2, false, 401}, {1, true, 403}, {1, false, 200}} {
		r := httptest.NewRequest("POST", "http://127.0.0.1:8001/mcp",
			strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
		r.Header.Set("Accept", "application/json, text/event-stream")
		r.Header.Set("Content-Type", "application/json")
		for range tc.count {
			r.Header.Add("Authorization", "Bearer "+key)
		}
		if tc.origin {
			r.Header.Set("Origin", "null")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.status || (w.Code == 200 && !strings.Contains(w.Body.String(), "ping")) {
			t.Fatalf("%+v %d %s", tc, w.Code, w.Body)
		}
	}
}

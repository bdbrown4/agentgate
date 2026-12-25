package doctor

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestIndependentTimeoutBudgets(t *testing.T) {
	for _, tt := range []struct {
		transport       string
		total, expected time.Duration
	}{
		{"http", 0, 30 * time.Second},
		{"http", 75 * time.Second, 75 * time.Second},
		{"stdio", 0, 40 * time.Second},
	} {
		options := Options{Timeout: 20 * time.Second}
		ctx, closeCtx, _, err := options.init(context.Background(), tt.transport, tt.total)
		if err != nil {
			t.Fatal(err)
		}
		deadline, ok := ctx.Deadline()
		closeCtx()
		if left := time.Until(deadline); !ok || left < tt.expected-time.Second || left > tt.expected {
			t.Errorf("%s %v budget is %v", tt.transport, tt.total, left)
		}
	}
}

func TestRejectInvalidOptions(t *testing.T) {
	for _, s := range []string{"https://user@host/path", "http://host/#private", "https://host/?query=1", "/relative", "file:///data", "http://host\\other"} {
		if _, err := Check(context.Background(), s, SiteOptions{}); err == nil {
			t.Errorf("accepted invalid target %q", s)
		}
	}
	if _, err := Check(context.Background(), "http://127.0.0.1/", SiteOptions{Headers: http.Header{"Cookie": {"a"}}}); err == nil {
		t.Fatal("accepted cookie")
	}
	if _, err := Check(context.Background(), "http://localhost/", SiteOptions{Headers: http.Header{"X-API-Key": {"a"}}}); err == nil {
		t.Fatal("accepted credentials on non-literal plain HTTP")
	}
	if _, err := CheckStdio(context.Background(), []string{"no-such-program"}, StdioOptions{AllowTools: []string{"lookup"}}); err == nil {
		t.Fatal("allowed cases without a file")
	}
}

func TestPlanAndSchema(t *testing.T) {
	for _, raw := range []string{`{"k":1,"k":2}`, `{"k":{"prototype":null}}`, `[1,9007199254740992]`, `{} []`, strings.Repeat("[", 50) + strings.Repeat("]", 50)} {
		if _, e := decode([]byte(raw), true); e == nil {
			t.Fatal("expected invalid input")
		}
	}
	s, err := decode([]byte(`{"type":"object","required":["n"],"properties":{"n":{"type":"integer","minimum":1,"maximum":12}},"additionalProperties":false}`), false)
	if err != nil || !validSchema(s, false) || !accepts(s, object{"n": 2.0}) {
		t.Fatal("valid schema rejected")
	}
	for _, args := range []object{{}, {"n": 1.5}, {"n": 13.0}, {"n": "2"}, {"n": 1.0, "x": false}} {
		if accepts(s, args) {
			t.Fatal("invalid case accepted")
		}
	}
	valid := object{"type": "object", "properties": object{"n": object{"type": "string", "pattern": "^a+$"}}}
	if !accepts(valid, object{"n": "aa"}) || accepts(valid, object{"n": "b"}) {
		t.Fatal("expected bounded pattern evaluation before running a case")
	}
	if accepts(object{"type": "object", "dependentSchemas": object{}}, object{}) {
		t.Fatal("unsupported constraint accepted")
	}
}

func TestEventBoundaryAndCorrelation(t *testing.T) {
	data, err := event(strings.NewReader("data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\r\rdata: {\"jsonrpc\":\"2.0\",\rdata: \"id\":2,\"result\":{}}\r\r"), 2)
	if err != nil || !strings.Contains(string(data), `"id":2`) {
		t.Fatal("wrong frame")
	}
	if _, err := event(strings.NewReader("data: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}\n"), 2); err == nil {
		t.Fatal("accepted an incomplete event")
	}
}

package main

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func TestGatewayReadDeadlineAndDrain(t *testing.T) {
	g, err := gateway.New(gateway.Options{Name: "Local", URL: "https://local.test"})
	if err != nil {
		t.Fatal(err)
	}
	server := gatewayServer(g)
	if server.ReadTimeout <= 0 || server.ReadHeaderTimeout <= 0 || server.WriteTimeout != 0 {
		t.Fatal("limit reads without interrupting long responses")
	}
	w := httptest.NewRecorder()
	g.ServeHTTP(w, httptest.NewRequest("POST", "https://local.test/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize"}`)))
	if len(g.MCP.IDs()) != 1 {
		t.Fatal(w.Code, w.Body)
	}
	if err = server.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
	end := time.Now().Add(2 * time.Second)
	for len(g.MCP.IDs()) != 0 {
		if time.Now().After(end) {
			t.Fatal("notification session leaked")
		}
		time.Sleep(time.Millisecond)
	}
}

package standalone

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const configForTest = `{"version":1,"site":{"name":"Local","url":"https://shop.example"},"mcp":[{"namespace":"catalog","url":"https://catalog.example/mcp","tools":{"lookup":{"public":true}}}]}`

func testPlan(t *testing.T, config string, offline bool) (*Plan, error) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "gateway.json")
	if err := os.WriteFile(path, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	return Load(path, offline)
}

func TestConnectPortAndDrainTimeout(t *testing.T) {
	for _, tc := range []struct {
		site string
		port int
	}{
		{"https://shop.example", 3000}, {"https://shop.example:443", 3000},
		{"http://localhost:80", 3000}, {"http://127.0.0.1", 3000},
		{"https://shop.example:80", 80}, {"https://shop.example:8443", 8443},
	} {
		plan, err := testPlan(t, strings.Replace(configForTest, "https://shop.example", tc.site, 1), true)
		if err != nil || plan.Port != tc.port || plan.DrainTimeout < 10*time.Second {
			t.Fatalf("site %s: %#v %v", tc.site, plan, err)
		}
	}
	config := strings.Replace(configForTest, `"namespace":"catalog"`, `"namespace":"catalog","timeoutMs":60000`, 1)
	plan, err := testPlan(t, config, true)
	if err != nil || plan.DrainTimeout < 60*time.Second || plan.DrainTimeout > 65*time.Second {
		t.Fatalf("grace period should cover the slowest source: %#v %v", plan, err)
	}
}

func TestConnectSafeConfigDiagnostics(t *testing.T) {
	t.Setenv("AGENTGATE_TEST_SOURCE", "private-credential")
	for _, tc := range []struct{ input, expect string }{
		{`{"version":1,"private":false}`, "Unknown field"},
		{`{"version":1,"version":2}`, "UTF-8 JSON"},
		{`{"version":2}`, "version 1"},
		{strings.Replace(configForTest, `"namespace":"catalog"`, `"namespace":"catalog","tokenEnv":"AGENTGATE_TEST_SOURCE"`, 1), "Missing or invalid credential in AGENTGATE_TEST_SOURCE"},
		{strings.Replace(configForTest, `"namespace":"catalog"`, `"namespace":"catalog","tokenEnv":"private-credential"`, 1), "Use an AGENTGATE_"},
		{strings.Replace(configForTest, `"public":true`, `"scopes":["staff"]`, 1), "No client grants"},
		{strings.Replace(configForTest, `"public":true`, `"public":false`, 1), "Choose public"},
		{strings.Replace(configForTest, "https://catalog.example", "https://private:credential@catalog.example", 1), "absolute URL"},
	} {
		_, err := testPlan(t, tc.input, false)
		msg := ConfigMessage(err)
		if !strings.Contains(msg, tc.expect) || strings.Contains(msg, "private") {
			t.Fatalf("unsafe or missing configuration diagnostic %q, expected %s", msg, tc.expect)
		}
	}
	if ConfigMessage(errors.New("private server detail")) != "" {
		t.Fatal("unexpected error exposed")
	}
}

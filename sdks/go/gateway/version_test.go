package gateway

import (
	"encoding/json"
	"testing"

	"github.com/bdbrown4/agentgate/sdks/go/internal/release"
)

// The MCP application can identify its own deployment. Operator reports
// always name the SDK that produced them, even with a custom server version.
func TestSDKVersionAndApplicationVersion(t *testing.T) {
	for _, version := range []string{"", "bakery-42"} {
		g, err := New(Options{URL: "https://example.org", Name: "bakery", Version: version})
		if err != nil {
			t.Fatal(err)
		}
		response := request(g, "", `{"id":1,"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}`)
		var reply struct {
			Result struct {
				ProtocolVersion string
				ServerInfo      struct{ Version string }
			}
		}
		if err := json.Unmarshal(response.Body.Bytes(), &reply); err != nil {
			t.Fatal(err)
		}
		want := version
		if want == "" {
			want = release.Version
		}
		if reply.Result.ServerInfo.Version != want || reply.Result.ProtocolVersion != "2025-11-25" {
			t.Fatalf("server and wire version mismatch: %v", reply.Result)
		}
		report, err := g.BuildGovernanceReport(GovernanceOptions{Deployment: "bakery", Release: "test"})
		if err != nil {
			t.Fatal(err)
		}
		if report["agentgate"] != release.Version {
			t.Fatalf("SDK version: %v", report["agentgate"])
		}
	}
}

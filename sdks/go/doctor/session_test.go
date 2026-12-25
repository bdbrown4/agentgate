package doctor

import (
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type sessionTransport func(*http.Request) (*http.Response, error)

func (send sessionTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	defer r.Body.Close()
	return send(r)
}

func TestInitializeAcceptsOnlyUnambiguousEndpointSessions(t *testing.T) {
	const endpoint = "https://shop.invalid/mcp"
	for _, tc := range []struct {
		name, target string
		ids          []string
		ok           bool
	}{
		{"same origin", "https://shop.invalid/alias", []string{"fixture"}, true},
		{"anonymous without session", "https://peer.invalid/mcp", nil, true},
		{"foreign session", "https://peer.invalid/mcp", []string{"fixture"}, false},
		{"foreign port", "https://shop.invalid:444/mcp", []string{"fixture"}, false},
		{"empty session", "https://shop.invalid/alias", []string{""}, false},
		{"duplicate session", "https://shop.invalid/alias", []string{"one", "two"}, false},
		{"invalid session", "https://shop.invalid/alias", []string{"has space"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newSite(t.Context(), endpoint, SiteOptions{AllowCrossOrigin: true, Options: Options{Timeout: time.Second}, MaxResponseBytes: 1024}, http.Header{"Authorization": {"synthetic"}})
			s.endpoint = endpoint
			requests := 0
			client := &http.Client{CheckRedirect: s.client.CheckRedirect, Transport: sessionTransport(func(req *http.Request) (*http.Response, error) {
				requests++
				got := req.URL.String()
				if (req.Header.Get("Authorization") != "") != (origin(got) == origin(endpoint)) {
					t.Fatal("incorrect credential scope")
				}
				if got == endpoint {
					return &http.Response{StatusCode: 307, Header: http.Header{"Location": {tc.target}}, Body: http.NoBody}, nil
				}
				if got != tc.target {
					t.Fatal("unexpected RPC destination")
				}
				headers := http.Header{"Content-Type": {"application/json"}}
				for _, value := range tc.ids {
					headers.Add("Mcp-Session-Id", value)
				}
				return &http.Response{StatusCode: 200, Header: headers, Body: io.NopCloser(strings.NewReader(`{"jsonrpc":"2.0","id":1,"result":{}}`))}, nil
			})}
			s.client, s.public = client, client
			_, err := s.send(object{"method": "initialize", "id": 1}, "")
			if requests != 2 || (err == nil) != tc.ok || (s.session != "") != (tc.ok && len(tc.ids) > 0) {
				t.Fatalf("unexpected session acceptance, requests %d; error %v", requests, err)
			}
		})
	}
}

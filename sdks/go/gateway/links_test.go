package gateway

import (
	"strings"
	"testing"
)

func TestLinkHelpersPropagateInvalidPageRewrites(t *testing.T) {
	g, err := New(Options{Name: "Demo", URL: "https://shop.example"})
	if err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []Page{{Links: map[string]string{"mcp": "bad"}}, {MarkdownURL: "//invalid.example/page.md"}, {DocumentationURL: "bad"}} {
		if links, err := g.DiscoveryLinks(invalid); err == nil || links != nil {
			t.Fatalf("invalid links: %#v %v", links, err)
		}
		if head, err := g.HeadTags(invalid); err == nil || head != "" {
			t.Fatalf("invalid head: %q %v", head, err)
		}
	}
	page := Page{Links: map[string]string{"mcp": "/tools"}}
	if links, err := g.DiscoveryLinks(page); err != nil || len(links) == 0 {
		t.Fatalf("valid links: %#v %v", links, err)
	}
	if head, err := g.HeadTags(page); err != nil || !strings.Contains(head, `href="/tools"`) {
		t.Fatalf("valid head: %q %v", head, err)
	}
}

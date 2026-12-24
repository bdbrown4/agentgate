package standalone

import (
	"context"
	"io"
	"net/http"
	"slices"
	"strings"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
)

// Gateway discovers remote peers only after a complete plan is validated.
func (p *Plan) Gateway(ctx context.Context) (*ag.Gateway, error) {
	if p.offline {
		return nil, invalid
	}
	g, err := ag.NewFederatedGateway(ctx, p.options, p.federation)
	if err != nil {
		return nil, err
	}
	for _, tool := range p.tools {
		if err := g.Tool(tool); err != nil {
			return nil, err
		}
	}
	err = Home(g, !slices.Contains(p.options.Disabled, "mcp"), !slices.Contains(p.options.Disabled, "a2a"))
	return g, err
}

// Home renders the public guide under content negotiation.
func Home(g *ag.Gateway, mcp, a2a bool) error {
	page := ag.Page{Absolute: true, MarkdownURL: "/agents.md"}
	head := g.HeadTags(page)
	foot := `<a href="/agents">Agent guide</a> · `
	if mcp {
		head += "\n" + `<script defer src="/webmcp.js"></script>`
		foot += `<a href="/mcp">MCP endpoint</a> · <a href="/mcp/server-card">MCP connection card</a> · <a href="/.well-known/mcp-server-card.json">MCP tool card</a> · `
	}
	if a2a {
		foot += `<a href="/.well-known/agent-card.json">A2A agent card</a> · `
	}
	return g.Document("/", false, func(w http.ResponseWriter, r *http.Request, _ ag.Principal) {
		if e := g.DiscoveryHeaders(w.Header(), page); e != nil {
			http.Error(w, "Internal error", 500)
			return
		}
		if ag.PrefersMarkdown(r.Header.Get("Accept")) {
			ag.MarkdownPage(w, g.AgentsMarkdown(false), true)
			return
		}
		html := strings.Replace(g.AgentsPage(), "</head>", head+"\n</head>", 1)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, strings.Replace(html, "<footer>", "<footer>"+foot, 1))
	})
}

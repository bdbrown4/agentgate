package gateway

import (
	_ "embed"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

const (
	CatalogPath     = "/.well-known/ai-catalog.json"
	ToolCardPath    = "/.well-known/mcp-server-card.json"
	ServerCardPath  = "/mcp/server-card"
	ServerCardAlias = "/.well-known/mcp/server-card.json"
	AgentCardPath   = "/.well-known/agent-card.json"
	LegacyAgentPath = "/.well-known/agent.json"
	CatalogType     = "application/ai-catalog+json"
	ServerCardType  = "application/mcp-server-card+json"
	AgentCardType   = "application/a2a-agent-card+json"
)

var reserved = map[string]bool{CatalogPath: true, ToolCardPath: true, ServerCardPath: true, ServerCardAlias: true, AgentCardPath: true, LegacyAgentPath: true, "/mcp": true, "/a2a": true, "/health": true, "/webmcp.js": true}

//go:embed webmcp.js
var webAsset string

func media(raw, typ string) (float64, bool) {
	if raw == "" {
		raw = "*/*"
	}
	best, q := -1, 0.0
	for _, section := range strings.Split(strings.ToLower(raw), ",") {
		parts := strings.Split(section, ";")
		var score int
		switch strings.TrimSpace(parts[0]) {
		case typ:
			score = 2
		case strings.SplitN(typ, "/", 2)[0] + "/*":
			score = 1
		case "*/*":
			score = 0
		default:
			continue
		}
		if score <= best {
			continue
		}
		best = score
		q = 1
		for _, p := range parts[1:] {
			p = strings.TrimSpace(p)
			if strings.HasPrefix(p, "q=") {
				value, e := strconv.ParseFloat(p[2:], 64)
				if e != nil || !(value >= 0 && value <= 1) {
					value = 0
				}
				q = value
				break
			}
		}
	}
	return q, best == 2
}
func PrefersMarkdown(accept string) bool {
	m, _ := media(accept, "text/markdown")
	h, _ := media(accept, "text/html")
	return m > h
}
func EstimateMarkdownTokens(body string) int { return (len(body) + 3) / 4 }
func MergeVary(fields ...string) string {
	seen := map[string]bool{}
	var values []string
	for _, line := range fields {
		for _, k := range strings.Split(line, ",") {
			name := strings.TrimSpace(k)
			if name == "*" {
				return "*"
			}
			lower := strings.ToLower(name)
			if lower != "" && !seen[lower] {
				values = append(values, name)
				seen[lower] = true
			}
		}
	}
	return strings.Join(values, ", ")
}
func vary(h http.Header, names string) { h.Set("Vary", MergeVary(h.Get("Vary"), names)) }
func MarkdownPage(w http.ResponseWriter, body string, tokens bool) {
	h := w.Header()
	vary(h, "Accept")
	h.Set("Content-Type", "text/markdown; charset=utf-8")
	if tokens {
		h.Set("X-Markdown-Tokens", strconv.Itoa(EstimateMarkdownTokens(body)))
	}
	_, _ = w.Write([]byte(body))
}

type Link struct{ Href, Rel, Type string }
type Page struct {
	Absolute                      bool
	MarkdownURL, DocumentationURL string
}

func (g *Gateway) publicURL(value string) string {
	u, e := url.Parse(value)
	if e != nil || u.User != nil || strings.ContainsAny(value, "<>\" \r\n\t\\") {
		return ""
	}
	base := *g.url
	base.Path = g.Path("/")
	result := base.ResolveReference(u)
	if (result.Scheme == "https" || result.Scheme == "http") && result.Hostname() != "" {
		return result.String()
	}
	return ""
}
func (g *Gateway) DiscoveryLinks(page Page) []Link {
	var links []Link
	add := func(on bool, path, rel, mime string) {
		if !on {
			return
		}
		href := g.Path(path)
		if page.Absolute {
			href = g.Absolute(path)
		}
		links = append(links, Link{href, rel, mime})
	}
	add(g.enabled("llmsTxt"), "/llms.txt", "llms-txt", "text/markdown")
	add(g.enabled("aiCatalog"), CatalogPath, "ai-catalog", CatalogType)
	add(g.enabled("mcp"), "/mcp", "mcp", "")
	add(g.enabled("a2a"), "/a2a", "a2a", "")
	add(g.opts.Guides.Agents, "/agents", "service-doc", "text/html")
	add(g.opts.Guides.AgentsMarkdown, "/agents.md", "service-doc", "text/markdown")
	if page.DocumentationURL != "" {
		if href := g.publicURL(page.DocumentationURL); href != "" {
			links = append(links, Link{href, "service-doc", "text/html"})
		}
	}
	if page.MarkdownURL != "" {
		if href := g.publicURL(page.MarkdownURL); href != "" {
			links = append(links, Link{href, "alternate", "text/markdown"})
		}
	}
	return links
}
func (g *Gateway) HeadTags(page Page) string {
	var tags []string
	for _, l := range g.DiscoveryLinks(page) {
		line := `<link rel="` + l.Rel + `" href="` + html.EscapeString(l.Href) + `"`
		if l.Type != "" {
			line += ` type="` + l.Type + `"`
		}
		tags = append(tags, line+">")
	}
	return strings.Join(tags, "\n")
}
func (g *Gateway) DiscoveryHeaders(h http.Header, page Page) {
	var entries []string
	for _, l := range g.DiscoveryLinks(page) {
		line := "<" + l.Href + `>; rel="` + l.Rel + `"`
		if l.Type != "" {
			line += `; type="` + l.Type + `"`
		}
		entries = append(entries, line)
	}
	h.Set("Link", strings.Join(entries, ", "))
}
func (g *Gateway) RobotsTxt() string {
	return "# Agent discovery\nAgentmap: " + g.Absolute(CatalogPath) + "\n"
}
func (g *Gateway) Catalog() Object {
	host := g.url.Hostname()
	entries := []Object{}
	add := func(key, suffix, label, desc, typ, href string) {
		if g.enabled(key) {
			entries = append(entries, Object{"identifier": "urn:air:" + host + ":gateway:" + suffix, "displayName": label, "description": desc, "type": typ, "url": href})
		}
	}
	target := g.Absolute(ServerCardPath)
	if g.opts.ServerCardURL != "" {
		if alternate := g.publicURL(g.opts.ServerCardURL); alternate != "" {
			target = alternate
		}
	}
	add("mcp", "mcp", g.opts.Name+" MCP server", "Model Context Protocol server (Streamable HTTP) exposing this site's tools.", ServerCardType, target)
	add("a2a", "a2a", g.opts.Name+" A2A agent", "Agent-to-Agent endpoint for delegated tasks.", AgentCardType, g.Absolute(AgentCardPath))
	add("llmsTxt", "llms-txt", "llms.txt", "Markdown map of this site for language models.", "text/markdown", g.Absolute("/llms.txt"))
	return Object{"specVersion": g.opts.CatalogVersion, "host": Object{"displayName": g.opts.Name, "identifier": host}, "entries": append(entries, g.opts.CatalogEntries...)}
}
func (g *Gateway) cardBase() Object {
	desc := g.opts.Description
	if desc == "" {
		desc = "MCP server for " + g.opts.Name + "."
	}
	return Object{"name": g.opts.ServerName, "version": g.opts.Version, "description": desc, "protocolVersion": Current, "supportedProtocolVersions": g.versions, "capabilities": g.capabilities(), "transport": Object{"type": "streamable-http", "url": g.Absolute("/mcp")}}
}
func (g *Gateway) ToolCard(p Principal) Object {
	card := g.cardBase()
	for _, kind := range []string{"tools", "resources", "prompts"} {
		v := g.Visible(kind, p)
		card[kind] = v
		if len(v) == 0 {
			delete(obj(card["capabilities"]), kind)
		}
	}
	return card
}
func (g *Gateway) ConnectionCard() Object {
	o := g.cardBase()
	s := g.opts.ServerName
	if ok, _ := regexp.MatchString(`^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$`, s); !ok || len(s) > 200 {
		parts := strings.Split(g.url.Hostname(), ".")
		for l, r := 0, len(parts)-1; l < r; l, r = l+1, r-1 {
			parts[l], parts[r] = parts[r], parts[l]
		}
		slug := strings.Trim(regexp.MustCompile(`[^a-z0-9._-]+`).ReplaceAllString(strings.ToLower(s), "-"), "-")
		if slug == "" {
			slug = "server"
		}
		o["name"] = strings.Join(parts, ".") + "/" + slug
	}
	desc := []rune(strings.TrimSpace(str(o["description"])))
	if len(desc) > 100 {
		desc = desc[:100]
	}
	o["description"] = strings.TrimSpace(string(desc))
	o["$schema"] = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
	o["remotes"] = []Object{{"url": g.Absolute("/mcp"), "type": "streamable-http", "supportedProtocolVersions": g.versions}}
	return o
}
func (g *Gateway) WebMCPScript() string {
	tools := []Object{}
	for _, tool := range g.Visible("tools", anonymous("")) {
		desc := str(tool["description"])
		if desc == "" {
			desc = str(tool["title"])
		}
		if desc == "" {
			desc = str(tool["name"])
		}
		v := Object{"name": tool["name"], "description": desc, "inputSchema": tool["inputSchema"]}
		put(v, "title", str(tool["title"]))
		if g.opts.WebMCP.Result == "structured" && has(tool, "outputSchema") {
			v["outputSchema"] = tool["outputSchema"]
		}
		if hint, ok := obj(tool["annotations"])["readOnlyHint"]; ok {
			v["annotations"] = Object{"readOnlyHint": hint}
		}
		tools = append(tools, v)
	}
	config := Object{}
	put(config, "credentials", g.opts.WebMCP.Credentials)
	put(config, "result", g.opts.WebMCP.Result)
	payload := jsonBytes([]any{g.Path("/mcp"), tools, config})
	return strings.Replace(webAsset, "__AGENTGATE_PUBLIC_CONFIG__", string(payload), 1)
}
func markdownEscape(s string) string {
	var b strings.Builder
	for _, r := range strings.Join(strings.Fields(s), " ") {
		if strings.ContainsRune("\\`*{}[]()<>#+!|~", r) {
			b.WriteRune('\\')
		}
		if r >= 32 && r != 127 {
			b.WriteRune(r)
		}
	}
	return b.String()
}
func (g *Gateway) AgentsMarkdown(llms bool) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# %s\n\n> %s\n\n## Connect\n\n", markdownEscape(g.opts.Name), markdownEscape(g.opts.Description))
	for _, l := range g.DiscoveryLinks(Page{Absolute: true}) {
		fmt.Fprintf(&b, "- [%s](%s)\n", l.Rel, l.Href)
	}
	rich := !llms || g.opts.Guides.LLMSTxt
	if rich && g.enabled("mcp") {
		b.WriteString("\n## Tools\n\n")
		for _, t := range g.Visible("tools", anonymous("")) {
			fmt.Fprintf(&b, "- %s: %s\n", markdownEscape(str(t["name"])), markdownEscape(str(t["description"])))
		}
	}
	if rich && len(g.opts.Guides.Facts) > 0 {
		b.WriteString("\n## Host facts\n\n")
		for _, f := range g.opts.Guides.Facts {
			fmt.Fprintf(&b, "- **%s**: %s\n", markdownEscape(f.Title), markdownEscape(f.Body))
		}
	}
	return b.String()
}
func (g *Gateway) AgentsPage() string {
	var b strings.Builder
	fmt.Fprintf(&b, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">%s<title>%s for agents</title></head><body><main><h1>%s</h1><p>%s</p><h2>Connect</h2><ul>`, g.HeadTags(Page{Absolute: true}), html.EscapeString(g.opts.Name), html.EscapeString(g.opts.Name), html.EscapeString(g.opts.Description))
	for _, l := range g.DiscoveryLinks(Page{Absolute: true}) {
		fmt.Fprintf(&b, `<li><a href="%s">%s</a></li>`, html.EscapeString(l.Href), l.Rel)
	}
	b.WriteString("</ul><h2>Tools</h2><ul>")
	if g.enabled("mcp") {
		for _, t := range g.Visible("tools", anonymous("")) {
			fmt.Fprintf(&b, "<li><code>%s</code> %s</li>", html.EscapeString(str(t["name"])), html.EscapeString(str(t["description"])))
		}
	}
	b.WriteString("</ul>")
	for _, f := range g.opts.Guides.Facts {
		fmt.Fprintf(&b, "<h2>%s</h2><p>%s</p>", html.EscapeString(f.Title), html.EscapeString(f.Body))
	}
	return b.String() + "</main></body></html>"
}
func (g *Gateway) document(w http.ResponseWriter, r *http.Request, path string, p Principal) bool {
	h := w.Header()
	accept := r.Header.Get("Accept")
	doc := func(typ string, obj any) { h.Set("Content-Type", typ+"; charset=utf-8"); jsonResponse(w, 200, obj) }
	switch {
	case path == CatalogPath && g.enabled("aiCatalog"):
		doc(CatalogType, g.Catalog())
	case (path == ServerCardPath || path == ServerCardAlias) && g.enabled("aiCatalog") && g.enabled("mcp"):
		h.Set("Cache-Control", "public, max-age=300")
		doc(ServerCardType, g.ConnectionCard())
	case path == ToolCardPath && g.enabled("aiCatalog") && g.enabled("mcp"):
		h.Set("Cache-Control", "private, no-store")
		vary(h, "Authorization, X-API-Key")
		doc(ServerCardType, g.ToolCard(p))
	case path == "/a2a" && g.enabled("a2a"):
		h.Set("Allow", "POST, OPTIONS")
		jsonResponse(w, 405, Object{"error": "method_not_allowed", "agentCard": g.Absolute(AgentCardPath)})
	case (path == AgentCardPath || path == LegacyAgentPath) && g.enabled("a2a"):
		preferred, explicit := media(accept, "application/json")
		card, _ := media(accept, AgentCardType)
		typ := AgentCardType
		if path == LegacyAgentPath || explicit && preferred > 0 && preferred >= card {
			typ = "application/json"
		}
		vary(h, "Accept, A2A-Version")
		doc(typ, g.Agent.Card(path != LegacyAgentPath && a2aModern(r)))
	case path == "/webmcp.js" && g.enabled("mcp"):
		h.Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = w.Write([]byte(g.WebMCPScript()))
	case path == "/agents" && g.opts.Guides.Agents:
		vary(h, "Accept")
		if PrefersMarkdown(accept) {
			MarkdownPage(w, g.AgentsMarkdown(false), g.opts.Guides.Tokens)
		} else {
			h.Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(g.AgentsPage()))
		}
	case path == "/llms.txt" && g.enabled("llmsTxt") || path == "/agents.md" && g.opts.Guides.AgentsMarkdown:
		MarkdownPage(w, g.AgentsMarkdown(path == "/llms.txt"), g.opts.Guides.Tokens)
	default:
		return false
	}
	return true
}

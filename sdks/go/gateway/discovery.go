package gateway

import (
	"cmp"
	_ "embed"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/bdbrown4/agentgate/sdks/go/registry"
)

const (
	ServerCardSchemaURL = registry.ServerCardSchemaURL
	CatalogPath         = "/.well-known/ai-catalog.json"
	ToolCardPath        = "/.well-known/mcp-server-card.json"
	ServerCardPath      = "/mcp/server-card"
	ServerCardAlias     = "/.well-known/mcp/server-card.json"
	AgentCardPath       = "/.well-known/agent-card.json"
	LegacyAgentPath     = "/.well-known/agent.json"
	CatalogType         = "application/ai-catalog+json"
	ServerCardType      = "application/mcp-server-card+json"
	AgentCardType       = "application/a2a-agent-card+json"
)

var reserved = map[string]bool{CatalogPath: true, ToolCardPath: true, ServerCardPath: true, ServerCardAlias: true, AgentCardPath: true, LegacyAgentPath: true, "/mcp": true, "/a2a": true, "/health": true, "/webmcp.js": true}

//go:embed webmcp.js
var webAsset string

//go:embed webmcp.mjs
var loaderAsset string

// WebMCPLoader returns a standalone browser ES module exporting loadWebMcp
// and webMcpManager. Serve it with the text/javascript media type.
func WebMCPLoader() string { return loaderAsset }

func media(raw, typ string) (float64, bool) {
	if raw == "" {
		raw = "*/*"
	}
	best, q := -1, 0.0
	for _, section := range splitParams(strings.ToLower(raw), ',', false) {
		parts := splitParams(section, ';', false)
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
		if score < best {
			continue
		}
		best = score
		q = 1
		for _, p := range parts[1:] {
			p = strings.TrimSpace(p)
			if name, raw, ok := strings.Cut(p, "="); ok && strings.TrimSpace(name) == "q" {
				raw = strings.TrimSpace(raw)
				value, e := strconv.ParseFloat(raw, 64)
				if e != nil || !qualityPattern.MatchString(raw) {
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
	vary(w.Header(), "Accept")
	writeMarkdownDocument(w, body, Guides{Tokens: tokens})
}
func writeMarkdownDocument(w http.ResponseWriter, body string, opts Guides) {
	h := w.Header()
	count := opts.CountTokens
	if count == nil && opts.Tokens {
		count = EstimateMarkdownTokens
	}
	if err := setMarkdownCount(h, body, count); err != nil {
		jsonResponse(w, 500, Object{"error": "internal_error"})
		return
	}
	h.Set("Content-Type", "text/markdown; charset=utf-8")
	_, _ = w.Write([]byte(body))
}

type Link struct {
	Href  string `json:"url"`
	Rel   string `json:"rel"`
	Type  string `json:"type,omitempty"`
	Title string `json:"title,omitempty"`
}
type Page struct {
	Absolute                      bool
	MarkdownURL, DocumentationURL string
	Links                         map[string]string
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
func (g *Gateway) RobotsTxt() string {
	return "# Agent discovery\nAgentmap: " + g.Absolute(CatalogPath) + "\n"
}

// MCPServerCardURL returns the public URL used in the AI catalog.
func (g *Gateway) MCPServerCardURL() string {
	if g.opts.ServerCardURL != "" {
		if url := g.publicURL(g.opts.ServerCardURL); url != "" {
			return url
		}
	}
	return g.Absolute(ServerCardPath)
}
func (g *Gateway) Catalog() Object {
	host := g.url.Hostname()
	entries := []Object{}
	add := func(key, suffix, label, desc, typ, href string) {
		if g.enabled(key) {
			entries = append(entries, Object{"identifier": "urn:air:" + host + ":gateway:" + suffix, "displayName": label, "description": desc, "type": typ, "url": href})
		}
	}
	target := g.MCPServerCardURL()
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
	return Object{"name": cmp.Or(g.opts.ServerName, g.opts.Name), "version": g.opts.Version, "description": desc, "protocolVersion": Current, "supportedProtocolVersions": g.versions, "capabilities": g.capabilities(), "transport": Object{"type": "streamable-http", "url": g.Absolute("/mcp")}}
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
		slug := strings.Trim(regexp.MustCompile(`[^a-z0-9._-]+`).ReplaceAllString(strings.ToLower(cmp.Or(s, g.opts.Name)), "-"), "-.")
		slug = cmp.Or(slug[:min(60, len(slug))], "mcp")
		o["name"] = strings.Join(parts, ".") + "/" + slug
	}
	desc := []rune(strings.TrimSpace(str(o["description"])))
	if len(desc) > 100 {
		desc = desc[:100]
	}
	o["description"] = cmp.Or(strings.TrimSpace(string(desc)), "MCP server.")
	o["$schema"] = ServerCardSchemaURL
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
		if path != LegacyAgentPath {
			vary(h, "Accept, A2A-Version")
		}
		doc(typ, g.Agent.Card(path != LegacyAgentPath && a2aModern(r)))
	case path == "/webmcp.js" && g.enabled("mcp"):
		h.Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = w.Write([]byte(g.WebMCPScript()))
	case path == "/agents" && g.opts.Guides.Agents:
		vary(h, "Accept")
		if PrefersMarkdown(accept) {
			writeMarkdownDocument(w, g.AgentsMarkdown(false), g.opts.Guides)
		} else {
			h.Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(g.AgentsPage()))
		}
	case path == "/llms.txt" && g.enabled("llmsTxt") || path == "/agents.md" && g.opts.Guides.AgentsMarkdown:
		writeMarkdownDocument(w, g.AgentsMarkdown(path == "/llms.txt"), g.opts.Guides)
	default:
		return false
	}
	return true
}

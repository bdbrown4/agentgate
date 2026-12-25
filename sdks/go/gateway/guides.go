package gateway

import (
	"fmt"
	"strings"
	"unicode"
)

type PublicGuideTool struct {
	Name             string `json:"name"`
	Title            string `json:"title,omitempty"`
	Description      string `json:"description"`
	Browser          bool   `json:"browser"`
	RequiresApproval bool   `json:"requiresApproval"`
}
type GuideEndpoint struct {
	Endpoint  string `json:"endpoint"`
	Transport string `json:"transport,omitempty"`
}
type PublicDescription struct {
	Name         string            `json:"name"`
	Description  string            `json:"description"`
	CanonicalURL string            `json:"canonicalUrl"`
	MCP          *GuideEndpoint    `json:"mcp,omitempty"`
	A2A          *GuideEndpoint    `json:"a2a,omitempty"`
	Catalog      string            `json:"catalog,omitempty"`
	Guides       map[string]string `json:"guides"`
	Tools        []PublicGuideTool `json:"tools"`
	Facts        []Fact            `json:"facts"`
}
type GuideLink struct{ Title, URL, Note string }

func oneLine(s string) string { return strings.Join(strings.Fields(s), " ") }

// PublicDescription snapshots only anonymous metadata. Required authentication
// on the transport does not turn a public declaration into a scoped one.
func (g *Gateway) PublicDescription(extra ...Fact) PublicDescription {
	d := PublicDescription{Name: g.opts.Name, Description: g.opts.Description, CanonicalURL: g.opts.URL + g.opts.BasePath,
		Guides: map[string]string{}, Tools: []PublicGuideTool{}, Facts: []Fact{}}
	if g.opts.BasePath == "" {
		d.CanonicalURL += "/"
	}
	for _, rows := range [][]Fact{g.opts.Guides.Facts, extra} {
		for _, f := range rows {
			d.Facts = append(d.Facts, Fact{oneLine(f.Title), oneLine(f.Body)})
		}
	}
	if g.enabled("mcp") {
		d.MCP = &GuideEndpoint{g.Absolute("/mcp"), "streamable-http"}
		for _, v := range g.Visible("tools", anonymous("")) {
			title := str(v["title"])
			if title == "" {
				title = str(obj(v["annotations"])["title"])
			}
			d.Tools = append(d.Tools, PublicGuideTool{str(v["name"]), title, str(v["description"]), true, v["requiresApproval"] == true})
		}
	}
	if g.enabled("a2a") {
		d.A2A = &GuideEndpoint{Endpoint: g.Absolute("/a2a")}
	}
	if g.enabled("aiCatalog") {
		d.Catalog = g.Absolute(CatalogPath)
	}
	if g.opts.Guides.Agents {
		d.Guides["agents"] = g.Absolute("/agents")
	}
	if g.opts.Guides.AgentsMarkdown {
		d.Guides["agentsMarkdown"] = g.Absolute("/agents.md")
	}
	if g.enabled("llmsTxt") {
		d.Guides["llmsTxt"] = g.Absolute("/llms.txt")
	}
	return d
}

// Limit UTF-16 code units without splitting a Unicode scalar.
func cleanMetadata(s string, limit int) string {
	var b strings.Builder
	for _, ch := range s {
		limit--
		if ch > 0xffff {
			limit--
		}
		if limit < 0 {
			break
		}
		if unicode.IsControl(ch) || unicode.Is(unicode.Bidi_Control, ch) || ch == '\ufeff' {
			ch = ' '
		}
		b.WriteRune(ch)
	}
	return oneLine(b.String())
}
func guideMD(s string, limit int) string {
	text := []rune(cleanMetadata(s, limit))
	word := func(i int) bool {
		if i < 0 || i >= len(text) {
			return false
		}
		ch := text[i]
		return ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '_'
	}
	var b strings.Builder
	for i, r := range text {
		if strings.ContainsRune("\\`*[]<>#|~&!", r) || r == '_' && (!word(i+1) || !word(i-1)) {
			b.WriteRune('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}
func guideStart(name, desc string) []string {
	lines := []string{"# " + name, ""}
	if desc != "" {
		lines = append(lines, "> "+desc, "")
	}
	return lines
}
func RenderLLMSTxt(name, description string, links []GuideLink) string {
	lines := guideStart(name, description)
	if len(links) > 0 {
		lines = append(lines, "## Links", "")
		for _, l := range links {
			line := "- [" + l.Title + "](" + l.URL + ")"
			if l.Note != "" {
				line += ": " + l.Note
			}
			lines = append(lines, line)
		}
		lines = append(lines, "")
	}
	return strings.Join(lines, "\n")
}
func (t PublicGuideTool) notes(render func(string) string) string {
	var notes []string
	if t.Description != "" {
		notes = append(notes, render(t.Description))
	}
	if t.Browser {
		notes = append(notes, "browser agents")
	}
	if t.RequiresApproval {
		notes = append(notes, "needs approval")
	}
	if len(notes) == 0 {
		return ""
	}
	return ": " + strings.Join(notes, " - ")
}
func (d PublicDescription) links() []GuideLink {
	return []GuideLink{{"Agents page", d.Guides["agents"], ""}, {"Agents guide (Markdown)", d.Guides["agentsMarkdown"], ""}, {"llms.txt", d.Guides["llmsTxt"], ""}, {"AI Catalog", d.Catalog, ""}}
}
func (d PublicDescription) markdown(llms bool) string {
	lines := guideStart(d.Name, d.Description)
	if !llms {
		lines = append(lines, "Canonical URL: "+d.CanonicalURL, "")
	}
	var connect []string
	if d.MCP != nil {
		connect = append(connect, "- MCP server: "+d.MCP.Endpoint+" ("+d.MCP.Transport+", Streamable HTTP)")
	}
	if d.A2A != nil {
		connect = append(connect, "- A2A agent: "+d.A2A.Endpoint)
	}
	if d.Catalog != "" {
		connect = append(connect, "- AI Catalog: "+d.Catalog)
	}
	if len(connect) > 0 {
		lines = append(lines, "## Connect", "", strings.Join(connect, "\n"), "")
		if !llms {
			lines = append(lines, "Agents start at these endpoints; every tool is listed below.", "")
		}
	}
	lines = append(lines, "## Tools", "")
	if len(d.Tools) == 0 {
		label := "No tools are public."
		if !llms {
			label += " Agents can still read this guide."
		}
		lines = append(lines, label)
	}
	for _, t := range d.Tools {
		name := guideMD(t.Name, 256)
		label := name
		if t.Title != "" && t.Title != t.Name {
			label += " (" + guideMD(t.Title, 256) + ")"
		}
		label += t.notes(func(s string) string { return guideMD(s, 2048) })
		if llms {
			target := ""
			if d.MCP != nil {
				target = "(" + d.MCP.Endpoint + ")"
			}
			label = "[" + name + "]" + target + ": " + label
		}
		lines = append(lines, "- "+label)
	}
	lines = append(lines, "")
	if len(d.Facts) > 0 {
		lines = append(lines, "## Host facts", "")
		for _, f := range d.Facts {
			lines = append(lines, "- **"+f.Title+"**: "+f.Body)
		}
		lines = append(lines, "")
	}
	var links []string
	heading := "## Links"
	all := d.links()
	if llms {
		heading = "## Guides"
		all = all[:2]
	}
	for _, link := range all {
		if link.URL != "" {
			links = append(links, "- ["+link.Title+"]("+link.URL+")")
		}
	}
	if len(links) > 0 {
		lines = append(lines, heading, "", strings.Join(links, "\n"), "")
	}
	return strings.Join(lines, "\n")
}
func RenderAgentsMarkdown(d PublicDescription) string { return d.markdown(false) }
func RenderLLMSTxtGuide(d PublicDescription) string   { return d.markdown(true) }
func RenderAgentsPage(d PublicDescription) string {
	e := EscapeHTML
	section := func(name, body string) string {
		if body == "" {
			return ""
		}
		return "<section>\n<h2>" + name + "</h2>\n" + body + "\n</section>\n"
	}
	var connect, entries, rows, links []string
	if d.MCP != nil {
		connect = append(connect, "<p><strong>MCP server:</strong> <code>"+e(d.MCP.Endpoint)+"</code> (Streamable HTTP)</p>")
	}
	if d.A2A != nil {
		connect = append(connect, "<p><strong>A2A agent:</strong> <code>"+e(d.A2A.Endpoint)+"</code></p>")
	}
	if d.Catalog != "" {
		connect = append(connect, fmt.Sprintf(`<p><strong>AI Catalog:</strong> <a href="%[1]s">%[1]s</a></p>`, e(d.Catalog)))
	}
	connect = append(connect, "<p>Agents connect to the endpoints above; the tools below are what an anonymous caller can already discover.</p>")
	for _, t := range d.Tools {
		label := e(t.Name)
		if t.Title != "" && t.Title != t.Name {
			label += ` <span class="title">(` + e(t.Title) + ")</span>"
		}
		entries = append(entries, "<li><code>"+label+"</code>"+t.notes(func(s string) string { return e(oneLine(s)) })+"</li>")
	}
	tools := "<p>No tools are public. Agents can still read this guide.</p>"
	if len(entries) > 0 {
		tools = "<ul>\n" + strings.Join(entries, "\n") + "\n</ul>"
	}
	facts := ""
	for _, f := range d.Facts {
		rows = append(rows, "<dt>"+e(f.Title)+"</dt>\n<dd>"+e(f.Body)+"</dd>")
	}
	if len(rows) > 0 {
		facts = "<dl>\n" + strings.Join(rows, "\n") + "\n</dl>"
	}
	for _, l := range d.links()[1:] {
		if l.URL != "" {
			links = append(links, `<a href="`+e(l.URL)+`">`+l.Title+"</a>")
		}
	}
	footer := strings.Join(links, " · ")
	if footer == "" {
		footer = e(d.CanonicalURL)
	}
	intro := ""
	description := "Agent guide for " + d.Name + "."
	if d.Description != "" {
		description = d.Description
		intro = "<p>" + e(d.Description) + "</p>"
	}
	return strings.Join([]string{`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">`,
		"<title>Agents · " + e(d.Name) + "</title>", `<meta name="description" content="` + e(description) + `">`,
		`<link rel="canonical" href="` + e(d.CanonicalURL) + `">`, `<style>
body { font: 16px/1.55 system-ui, sans-serif; max-width: 46rem; margin: 3rem auto; padding: 0 1.25rem; color: #1b1b1f; }
h1 { font-size: 2rem; margin-bottom: 0.25rem; }
h2 { font-size: 1.15rem; margin-top: 2rem; border-bottom: 1px solid #ddd; padding-bottom: 0.25rem; }
code { background: #f3f3f5; padding: 0.1rem 0.3rem; border-radius: 4px; }
.title { color: #555; }
footer { margin-top: 3rem; font-size: 0.9rem; color: #555; }
</style>`,
		"</head>", "<body>", "<main>", "<h1>" + e(d.Name) + "</h1>", intro,
		"<p>This guide describes what the site exposes to AI agents.</p>",
		section("Connect", strings.Join(connect, "\n")), section("Tools", tools), section("Host facts", facts),
		"<footer>" + footer + "</footer>", "</main>", "</body>", "</html>", ""}, "\n")
}

func (g *Gateway) AgentsMarkdown(llms bool) string {
	if llms && !g.opts.Guides.LLMSTxt {
		var links []GuideLink
		for _, row := range [][4]string{
			{"mcp", "MCP server", "/mcp", "tools for agents, Streamable HTTP"},
			{"mcp", "WebMCP script", "/webmcp.js", "registers our tools with in-browser agents"},
			{"a2a", "A2A agent", "/a2a", "delegate tasks to our agent"},
			{"aiCatalog", "AI Catalog", "/.well-known/ai-catalog.json", "machine-readable index of everything we expose"},
		} {
			if g.enabled(row[0]) {
				links = append(links, GuideLink{row[1], g.Absolute(row[2]), row[3]})
			}
		}
		return RenderLLMSTxt(g.opts.Name, g.opts.Description, links)
	}
	return g.PublicDescription().markdown(llms)
}
func (g *Gateway) AgentsPage() string { return RenderAgentsPage(g.PublicDescription()) }

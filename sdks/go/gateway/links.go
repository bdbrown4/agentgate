package gateway

import (
	"errors"
	"html"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var qualityPattern = regexp.MustCompile(`^(?:0(?:\.[0-9]{0,3})?|\.[0-9]{1,3}|1(?:\.0{0,3})?)$`)
var badLink = regexp.MustCompile(`[\x00-\x20\x7f<>"\\]`)

// Split without consuming punctuation inside quoted parameters or URI references.
func splitParams(raw string, delim byte, angles bool) []string {
	var out []string
	quote, angle, start := false, false, 0
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		switch {
		case quote && c == '\\':
			i++
		case !angle && c == '"':
			quote = !quote
		case angles && !quote && c == '<':
			angle = true
		case angles && !quote && c == '>':
			angle = false
		case c == delim && !quote && !angle:
			out = append(out, raw[start:i])
			start = i + 1
		}
	}
	return append(out, raw[start:])
}

func ParseLinkHeader(raw string) []Link {
	entries := []Link{}
	for _, part := range splitParams(raw, ',', true) {
		target, rest, ok := strings.Cut(strings.TrimSpace(part), ">")
		if !ok || !strings.HasPrefix(target, "<") {
			continue
		}
		entry := Link{Href: target[1:]}
		for _, pair := range splitParams(rest, ';', true) {
			k, v, ok := strings.Cut(pair, "=")
			if !ok {
				continue
			}
			v = strings.TrimSpace(v)
			if strings.HasPrefix(v, `"`) {
				if len(v) < 2 || !strings.HasSuffix(v, `"`) {
					continue
				}
				var field strings.Builder
				for i := 1; i < len(v)-1; i++ {
					if v[i] == '\\' && i < len(v)-2 {
						i++
					}
					field.WriteByte(v[i])
				}
				v = field.String()
			} else if strings.ContainsAny(v, " \t\r\n") {
				continue
			}
			switch strings.ToLower(strings.TrimSpace(k)) {
			case "rel":
				if entry.Rel == "" {
					entry.Rel = v
				}
			case "title":
				if entry.Title == "" {
					entry.Title = v
				}
			case "type":
				if entry.Type == "" {
					entry.Type = v
				}
			}
		}
		if entry.Rel != "" {
			entries = append(entries, entry)
		}
	}
	return entries
}
func escapedParam(v string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(v) + `"`
}

// MergeLinkHeader preserves host fields verbatim and appends a new relation and URL only once.
func MergeLinkHeader(raw string, entries []Link) string {
	var parts []string
	for _, part := range splitParams(raw, ',', true) {
		if v := strings.TrimSpace(part); v != "" {
			parts = append(parts, v)
		}
	}
	seen := map[string]bool{}
	key := func(l Link) string { return strings.ToLower(l.Rel) + " " + l.Href }
	for _, entry := range ParseLinkHeader(raw) {
		seen[key(entry)] = true
	}
	for _, entry := range entries {
		if seen[key(entry)] {
			continue
		}
		s := "<" + entry.Href + ">; rel=" + escapedParam(entry.Rel)
		if entry.Type != "" {
			s += "; type=" + escapedParam(entry.Type)
		}
		if entry.Title != "" {
			s += "; title=" + escapedParam(entry.Title)
		}
		if strings.ContainsAny(s, "\r\n") {
			continue
		}
		seen[key(entry)] = true
		parts = append(parts, s)
	}
	return strings.Join(parts, ", ")
}
func EscapeHTML(v string) string { return strings.ReplaceAll(html.EscapeString(v), "&#34;", "&quot;") }
func (g *Gateway) pageURL(raw string, absolute bool) (string, error) {
	path := strings.HasPrefix(raw, "/") && !strings.HasPrefix(raw, "//")
	low := strings.ToLower(raw)
	if badLink.MatchString(raw) || !path && !strings.HasPrefix(low, "https://") && !strings.HasPrefix(low, "http://") {
		return "", errors.New("invalid discovery URL")
	}
	ref, err := url.Parse(raw)
	if err != nil || ref.User != nil {
		return "", errors.New("invalid discovery URL")
	}
	u := g.url.ResolveReference(ref)
	if u.Hostname() == "" {
		return "", errors.New("invalid discovery hostname")
	}
	if u.Path == "" {
		u.Path = "/"
	}
	if path && !absolute {
		if strings.HasPrefix(u.EscapedPath(), "//") {
			return "", errors.New("ambiguous relative discovery URL")
		}
		u.Scheme = ""
		u.Host = ""
	}
	return u.String(), nil
}

// DiscoveryTargets resolves only enabled routes. Rewrites are already public paths.
func (g *Gateway) DiscoveryTargets(page Page) (map[string]string, error) {
	out := map[string]string{}
	for _, d := range []struct {
		key, path string
		enabled   bool
	}{
		{"llmsTxt", "/llms.txt", g.enabled("llmsTxt")}, {"aiCatalog", CatalogPath, g.enabled("aiCatalog")},
		{"agents", "/agents", g.opts.Guides.Agents}, {"agentsMarkdown", "/agents.md", g.opts.Guides.AgentsMarkdown},
		{"mcp", "/mcp", g.enabled("mcp")}, {"a2a", "/a2a", g.enabled("a2a")}} {
		if !d.enabled {
			continue
		}
		if custom, ok := page.Links[d.key]; ok {
			href, err := g.pageURL(custom, page.Absolute)
			if err != nil {
				return nil, err
			}
			out[d.key] = href
		} else if page.Absolute {
			out[d.key] = g.Absolute(d.path)
		} else {
			out[d.key] = g.Path(d.path)
		}
	}
	return out, nil
}

func (g *Gateway) pageLinks(page Page, head bool) ([]Link, error) {
	targets, err := g.DiscoveryTargets(page)
	if err != nil {
		return nil, err
	}
	pageMode := page.Links != nil || page.MarkdownURL != "" || page.DocumentationURL != ""
	legacy := head && !pageMode
	guide := "alternate"
	if pageMode {
		guide = "service-doc"
	}
	var out []Link
	add := func(k, rel, mime, title string) {
		if h, ok := targets[k]; ok {
			out = append(out, Link{h, rel, mime, title})
		}
	}
	if legacy {
		add("aiCatalog", "ai-catalog", CatalogType, "")
	} else {
		add("llmsTxt", "llms-txt", "text/markdown", "")
	}
	add("agents", guide, "text/html", "Agent guide")
	add("agentsMarkdown", guide, "text/markdown", "Agent guide (Markdown)")
	if legacy {
		add("llmsTxt", "llms-txt", "text/markdown", "")
	} else {
		add("aiCatalog", "ai-catalog", CatalogType, "")
		add("mcp", "mcp", "", "")
		add("a2a", "a2a", "", "")
	}
	for _, v := range []Link{{page.DocumentationURL, "service-doc", "text/html", ""}, {page.MarkdownURL, "alternate", "text/markdown", ""}} {
		if v.Href != "" {
			v.Href, err = g.pageURL(v.Href, page.Absolute)
			if err != nil {
				return nil, err
			}
			out = append(out, v)
		}
	}
	return out, nil
}

// DiscoveryLinks returns an error instead of silently dropping invalid rewrites.
func (g *Gateway) DiscoveryLinks(page Page) ([]Link, error) {
	return g.pageLinks(page, false)
}

// HeadTags validates the whole page before emitting any HTML.
func (g *Gateway) HeadTags(page Page) (string, error) {
	entries, err := g.pageLinks(page, true)
	if err != nil {
		return "", err
	}
	var tags []string
	for _, l := range entries {
		line := `<link rel="` + l.Rel + `"`
		if l.Type != "" {
			line += ` type="` + l.Type + `"`
		}
		if l.Title != "" {
			line += ` title="` + EscapeHTML(l.Title) + `"`
		}
		tags = append(tags, line+` href="`+EscapeHTML(l.Href)+`">`)
	}
	return strings.Join(tags, "\n"), nil
}

// DiscoveryHeaders validates all rewrites before modifying either header.
func (g *Gateway) DiscoveryHeaders(h http.Header, page Page) error {
	entries, err := g.pageLinks(page, false)
	if err != nil {
		return err
	}
	raw := strings.Join(h.Values("Link"), ", ")
	if len(entries) > 0 || raw != "" {
		h.Set("Link", MergeLinkHeader(raw, entries))
	}
	token := ""
	for _, l := range entries {
		if l.Rel == "alternate" && l.Type == "text/markdown" {
			token = "Accept"
		}
	}
	if v := MergeVary(strings.Join(h.Values("Vary"), ", "), token); v != "" {
		h.Set("Vary", v)
	}
	return nil
}

type NoticeOptions struct {
	Page                         Page
	Heading, ClassName, SiteName *string
}

func (g *Gateway) AgentNotice(opts NoticeOptions) (string, error) {
	links, err := g.DiscoveryTargets(opts.Page)
	if err != nil {
		return "", err
	}
	fallback := func(s *string, defaultValue string) string {
		if s != nil {
			return *s
		}
		return defaultValue
	}
	out := []string{`<aside class="` + EscapeHTML(fallback(opts.ClassName, "agentgate-notice")) + `">`}
	if heading := fallback(opts.Heading, "For AI agents"); heading != "" {
		out = append(out, "<p><strong>"+EscapeHTML(heading)+":</strong> "+EscapeHTML(fallback(opts.SiteName, g.opts.Name))+" publishes machine-readable descriptions of its public tools.</p>")
	}
	var rows []string
	for _, pair := range [][2]string{{"agents", "Agent guide"}, {"agentsMarkdown", "Agent guide (Markdown)"}, {"llmsTxt", "llms.txt"}, {"aiCatalog", "AI Catalog"}} {
		if href, ok := links[pair[0]]; ok {
			rows = append(rows, `<li><a href="`+EscapeHTML(href)+`">`+pair[1]+"</a></li>")
		}
	}
	if len(rows) > 0 {
		out = append(out, "<ul>", strings.Join(rows, "\n"), "</ul>")
	}
	return strings.Join(append(out, "</aside>"), "\n"), nil
}
func (g *Gateway) CatalogLinkTag() string {
	return `<link rel="ai-catalog" href="` + g.Path(CatalogPath) + `">`
}

func setMarkdownCount(h http.Header, text string, count func(string) int) error {
	if count != nil {
		n := count(text)
		if n < 0 || int64(n) > 9007199254740991 {
			return errors.New("invalid Markdown token count")
		}
		h.Set("X-Markdown-Tokens", strconv.Itoa(n))
	}
	return nil
}

// MarkdownHeaders copies existing headers and optionally uses an exact tokenizer.
func MarkdownHeaders(text string, existing http.Header, count func(string) int) (http.Header, error) {
	h := existing.Clone()
	if h == nil {
		h = make(http.Header)
	}
	h.Set("Content-Type", "text/markdown; charset=utf-8")
	h.Set("Vary", MergeVary(strings.Join(h.Values("Vary"), ", "), "Accept"))
	if err := setMarkdownCount(h, text, count); err != nil {
		return nil, err
	}
	return h, nil
}

// NegotiateMarkdown declines unrelated requests. Return nil text to let the host continue.
func NegotiateMarkdown(w http.ResponseWriter, r *http.Request, render func(*http.Request) (*string, error), count func(string) int) (bool, error) {
	if render == nil || r.Method != "GET" && r.Method != "HEAD" || !PrefersMarkdown(strings.Join(r.Header.Values("Accept"), ",")) {
		return false, nil
	}
	text, err := render(r)
	if err != nil || text == nil {
		return false, err
	}
	h, err := MarkdownHeaders(*text, w.Header(), count)
	if err != nil {
		return false, err
	}
	for k, v := range h {
		w.Header()[k] = v
	}
	if r.Method == "GET" {
		_, err = w.Write([]byte(*text))
	}
	return true, err
}

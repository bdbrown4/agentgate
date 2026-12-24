package doctor

import (
	"bytes"
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"unicode"
)

const catalogPath = "/.well-known/ai-catalog.json"
const aliasPath = "/.well-known/mcp/server-card.json"
const toolPath = "/.well-known/mcp-server-card.json"
const ucpPath = "/.well-known/ucp"

var tokens = regexp.MustCompile(`^[1-9][0-9]*$`)
var date = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func remote(card object) (string, []any) {
	entries := arr(card["remotes"])
	if len(entries) == 0 {
		entries = []any{card["transport"]}
	}
	for _, x := range entries {
		v := obj(x)
		if nonblank(v["url"]) && (!has(v, "type") || v["type"] == "streamable-http") {
			versions := v["supportedProtocolVersions"]
			if !has(v, "supportedProtocolVersions") {
				versions = card["supportedProtocolVersions"]
			}
			if versions != nil && arr(versions) == nil {
				return str(v["url"]), []any{nil}
			}
			return str(v["url"]), arr(versions)
		}
	}
	return "", nil
}

func catalogEntry(doc object) object {
	for _, v := range arr(doc["entries"]) {
		if strings.Contains(strings.ToLower(str(obj(v)["type"])), "mcp") {
			return obj(v)
		}
	}
	return nil
}

var definitions = regexp.MustCompile(`(?m)^ {0,3}\[[^\[\]\r\n]+\]:[ \t]*([^\r\n]*)`)
var destinations = regexp.MustCompile(`!?\[([^\[\]\r\n]*)\]\(([^()\r\n]*)\)`)

func view(text, endpoint string, link, markdown bool) string {
	if text == "" {
		return "unavailable"
	}
	u, err := url.Parse(endpoint)
	if err != nil || endpoint == "" {
		return "none"
	}
	path := u.RequestURI()
	if markdown {
		mark := func(raw string) {
			if words := strings.Fields(raw); len(words) > 0 {
				target := strings.Trim(words[0], "<>")
				link = link || target == endpoint || target == path
			}
		}
		text = definitions.ReplaceAllStringFunc(text, func(s string) string {
			mark(definitions.FindStringSubmatch(s)[1])
			return " "
		})
		text = destinations.ReplaceAllStringFunc(text, func(s string) string {
			parts := destinations.FindStringSubmatch(s)
			mark(parts[2])
			return " " + parts[1] + " "
		})
	}
	relative := false
	for _, token := range strings.FieldsFunc(text, func(c rune) bool {
		return unicode.IsSpace(c) || strings.ContainsRune("\"'`*()<>{}[]", c)
	}) {
		bare := strings.TrimRight(token, ".,;!")
		if token == endpoint || bare == endpoint {
			return "url"
		}
		relative = relative || len(path) > 1 && (token == path || bare == path)
	}
	if relative {
		return "path"
	}
	if link {
		return "link"
	}
	return "none"
}

func toolsEqual(entries []any, names map[string]object) bool {
	if entries == nil || len(entries) != len(names) {
		return false
	}
	seen := map[string]bool{}
	for _, x := range entries {
		t := obj(x)
		n := str(t["name"])
		live := names[n]
		if seen[n] || live == nil {
			return false
		}
		seen[n] = true
		for _, k := range []string{"inputSchema", "outputSchema", "annotations", "description", "title"} {
			if has(t, k) != has(live, k) || !reflect.DeepEqual(t[k], live[k]) {
				return false
			}
		}
	}
	return true
}

func (s *site) disabled(k string) bool { return slices.Contains(s.options.Disable, k) }
func (s *site) cors(r *Report, ref, label string) {
	if s.options.Origin == "" {
		return
	}
	plain := s.get(ref, true)
	comparison, _ := s.fetch(resolve(s.base, ref), "GET", http.Header{"Origin": {s.options.Origin}}, true, false, nil, 0)
	allow := comparison.headers.Values("Access-Control-Allow-Origin")
	readable := origin(s.options.Origin) == origin(s.base) || len(allow) == 1 && (allow[0] == s.options.Origin || allow[0] == "*")
	r.add("origin."+label, result(plain.status == 200 && comparison.status == 200 && plain.media == comparison.media && len(plain.body) > 0 && bytes.Equal(plain.body, comparison.body) && readable, "fail"), "")
}

func (s *site) front(r *Report, d *document, signals []string, home page) string {
	if s.options.Storefront {
		ref := d.find("alternate", "", "text/markdown").href
		alt := s.get(ref, true)
		linked := ""
		if alt.status == 200 && alt.media == "text/markdown" {
			linked = string(alt.body)
		}
		d.storefront(r, linked, ref != "" && strings.TrimSpace(linked) == "")
	}
	if !s.options.FrontDoor {
		return ""
	}
	md, _ := s.fetch(s.base, "GET", http.Header{"Accept": {"text/markdown"}}, false, false, nil, 0)
	head, _ := s.fetch(s.base, "HEAD", http.Header{"Accept": {"text/html"}}, false, false, nil, 0)
	text := ""
	if md.media == "text/markdown" {
		text = string(md.body)
	}
	headLinks := headerLinks(head.headers)
	endpoint := resolve(s.base, d.find("mcp", "", "").href)
	headMCP := slices.ContainsFunc(headLinks, func(l link) bool { return l.rel == "mcp" })
	allMatch := endpoint != "" && !slices.ContainsFunc(append(headLinks, d.links...), func(l link) bool {
		return l.rel == "mcp" && l.source != "body-link" && resolve(s.base, l.href) != endpoint
	})
	r.add("front-door.links", result(head.status == 200 && head.headers.Get("Link") != "" && (s.disabled("mcp") || headMCP && allMatch && slices.Contains(signals, "head-metadata") && slices.Contains(signals, "http-header")), "fail"), "")
	mdHead, _ := s.fetch(s.base, "HEAD", http.Header{"Accept": {"text/markdown"}}, false, false, nil, 0)
	varies := true
	for _, p := range []page{home, head, md, mdHead} {
		vary := strings.Split(strings.ToLower(strings.Join(p.headers.Values("Vary"), ",")), ",")
		varies = varies && slices.ContainsFunc(vary, func(v string) bool { return strings.TrimSpace(v) == "accept" })
	}
	r.add("front-door.markdown", result(md.status == 200 && mdHead.status == 200 && mdHead.media == "text/markdown" && strings.TrimSpace(text) != "" && varies, "fail"), "")
	count, other := md.headers.Get("X-Markdown-Tokens"), mdHead.headers.Get("X-Markdown-Tokens")
	state := "warn"
	if count != "" || other != "" {
		state = result(count == other && tokens.MatchString(count), "fail")
	}
	r.add("front-door.tokens", state, "")
	if !s.disabled("ucp") {
		profile := s.get(ucpPath, true)
		check := "skip"
		if profile.status == 200 && profile.media != "text/html" {
			u := obj(profile.document()["ucp"])
			check = result(date.MatchString(str(u["version"])) && obj(u["services"]) != nil && obj(u["payment_handlers"]) != nil, "fail")
		} else if d.find("ucp", ucpPath, "").href != "" {
			check = "fail"
		}
		r.add("front-door.ucp", check, "Profile shape only")
	}
	return text
}

func (s *site) guides(r *Report, d *document) string {
	llms := ""
	for _, f := range []struct{ area, path, label, rel string }{
		{"llmsTxt", "/llms.txt", "llms-txt", "llms-txt"},
		{"guides", "/agents", "guides.agents", ""},
		{"guides", "/agents.md", "guides.agents-md", ""},
		{"a2a", "/.well-known/agent-card.json", "a2a.agent-card", ""},
	} {
		if s.disabled(f.area) {
			continue
		}
		ref := d.find(f.rel, f.path, "").href
		missing := "fail"
		if ref == "" {
			ref = f.path
			missing = "warn"
		}
		p := s.get(ref, false)
		valid := p.status == 200 && strings.TrimSpace(string(p.body)) != ""
		switch {
		case f.area == "a2a":
			valid = valid && arr(p.document()["skills"]) != nil
		case f.path == "/agents":
			valid = valid && (p.media == "text/html" || p.media == "application/xhtml+xml")
		default:
			valid = valid && (p.media == "text/plain" || p.media == "text/markdown")
		}
		r.add("fetch."+f.label, result(valid, missing), "")
		if f.area == "llmsTxt" && valid {
			llms = string(p.body)
		}
		if valid && f.path != "/agents" {
			s.cors(r, ref, f.label)
		}
	}
	return llms
}

func hasRemote(card object, endpoint string) bool {
	if endpoint == "" {
		return false
	}
	for _, v := range arr(card["remotes"]) {
		if obj(v)["type"] == "streamable-http" && resolve("", str(obj(v)["url"])) == endpoint {
			return true
		}
	}
	return false
}

func activeListing(doc object, name, endpoint string) bool {
	server := obj(doc["server"])
	meta := obj(obj(doc["_meta"])["io.modelcontextprotocol.registry/official"])
	return server["name"] == name && nonblank(server["version"]) && meta["status"] == "active" &&
		(!has(meta, "isLatest") || meta["isLatest"] == true) && hasRemote(server, endpoint)
}

func (s *site) domain(r *Report, alias page) {
	fallback := hasRemote(alias.document(), s.endpoint)
	matched := false
	if !s.disabled("aiCatalog") {
		root := s.get(catalogPath, true).document()
		targets := map[string]bool{}
		for _, item := range arr(root["entries"]) {
			e := obj(item)
			if e["type"] != "application/mcp-server-card+json" {
				continue
			}
			if has(e, "data") {
				if !has(e, "url") && hasRemote(obj(e["data"]), s.endpoint) {
					matched = true
				}
			} else if target := str(e["url"]); target != "" && len(targets) < 8 && !targets[target] {
				targets[target] = true
				if hasRemote(s.get(target, true).document(), s.endpoint) {
					matched = true
				}
			}
		}
	}
	state := "fail"
	if matched || fallback && s.disabled("aiCatalog") {
		state = "pass"
	} else if fallback {
		state = "warn"
	}
	r.add("domain-root.mcp", state, "")
	state = result(fallback, "warn")
	if alias.status == 404 {
		state = "skip"
	}
	r.add("domain-root.alias", state, "")
}

func (s *site) inspect(r *Report) {
	home, e := s.fetch(s.base, "GET", http.Header{"Accept": {"text/html"}}, false, false, nil, 0)
	if e != nil {
		r.Incomplete = e != errProtocol
		r.add("home.reachable", "fail", "Unable to read a bounded response")
		return
	}
	r.add("home.reachable", "pass", "")
	r.add("home.status", result(home.status == 200, "fail"), fmt.Sprintf("HTTP %d", home.status))
	r.add("home.content-type", result(home.media == "text/html" || home.media == "application/xhtml+xml", "fail"), "")
	if home.status != 200 {
		return
	}
	d := parse(home)
	signals := []string{}
	for _, l := range d.links {
		if l.rel == "mcp" && l.source != "body-link" && !slices.Contains(signals, l.source) {
			signals = append(signals, l.source)
		}
	}
	llms := s.guides(r, d)
	markdown := s.front(r, d, signals, home)
	var catalog object
	catalogLink := d.find("ai-catalog", catalogPath, "").href
	if !s.disabled("aiCatalog") {
		path := catalogLink
		missing := "fail"
		if path == "" {
			path = catalogPath
			missing = "warn"
		}
		catalog = s.get(path, false).document()
		if catalog != nil {
			s.cors(r, path, "catalog")
		}
		r.add("catalog.entries", result(arr(catalog["entries"]) != nil, missing), "")
	}
	if s.disabled("mcp") {
		r.add("mcp.handshake", "skip", "")
		return
	}
	direct := d.find("mcp", "/mcp", "")
	entry := catalogEntry(catalog)
	cardRef := str(entry["url"])
	card := obj(entry["data"])
	if cardRef != "" {
		card = s.get(cardRef, false).document()
		if card != nil {
			s.cors(r, cardRef, "connection-card")
		}
	}
	address, versions := remote(card)
	if address != "" && catalogLink != "" {
		signals = append(signals, "ai-catalog")
	}
	aliasPage := s.get(aliasPath, true)
	alias, aliasVersions := remote(aliasPage.document())
	if address == "" && cardRef == "" {
		address, versions = alias, aliasVersions
	}
	toolLink := d.find("", toolPath, "").href
	path := toolLink
	if path == "" {
		path = toolPath
	}
	toolCard := s.get(path, false).document()
	toolRemote, _ := remote(toolCard)
	if toolLink != "" && toolRemote != "" {
		signals = append(signals, "server-card")
	}
	choice := direct.href
	if choice == "" {
		choice = address
	}
	if choice == "" {
		choice = toolRemote
	}
	if choice == "" {
		choice = "/mcp"
	}
	s.endpoint = resolve(s.base, choice)
	if s.options.DomainRoot {
		s.domain(r, aliasPage)
	}
	outcome, state := "handshake-failed", "fail"
	switch {
	case s.endpoint == "" || direct.href == "" && cardRef != "" && address == "":
		r.add("mcp.handshake", "fail", "Invalid or unavailable advertised server card or endpoint")
	case origin(s.endpoint) != origin(s.base):
		r.add("mcp.handshake", "skip", "Off-origin endpoint")
		outcome, state = "off-origin", "skip"
		if s.options.Registry != "" {
			r.add("registry.mcp", "fail", "Cannot verify an off-origin endpoint")
		}
		if len(s.options.ExpectTools) > 0 {
			r.add("mcp.expected-tools", "fail", "")
		}
	default:
		tools := inspectMCP(r, &rpc{wire: s}, s.options.ExpectTools, false, nil)
		listed := slices.ContainsFunc(r.Checks, func(f Finding) bool { return f.ID == "mcp.tools-list" && (f.Status == "pass" || f.Status == "warn") })
		switch {
		case listed:
			outcome, state = "ready", "pass"
		case s.denied == 401:
			outcome = "unauthorized"
		case s.denied == 403:
			outcome = "forbidden"
		case r.Handshake != nil:
			outcome = "listing-failed"
		}
		if cardRef != "" || address != "" {
			ok := resolve(s.base, address) == s.endpoint && (len(versions) == 0 || slices.Contains(versions, r.Handshake["protocolVersion"]))
			r.add("mcp.connection-card", result(ok, "fail"), "")
		}

		if listed && (toolCard != nil || toolLink != "") {
			match := toolsEqual(arr(toolCard["tools"]), tools) && (toolRemote == "" || resolve(s.base, toolRemote) == s.endpoint)
			r.add("mcp.tool-card-matches", result(match, "fail"), "")
		}
		if name := s.options.Registry; name != "" {
			reg, _ := s.fetch("https://registry.modelcontextprotocol.io/v0.1/servers/"+url.PathEscape(name)+"/versions/latest", "GET", nil, true, true, nil, 0)
			r.add("registry.mcp", result(activeListing(reg.document(), name, s.endpoint), "fail"), "")
		}
	}
	html, md := view(d.text, s.endpoint, direct.source == "body-link", false), "skip"
	if s.options.FrontDoor {
		md = view(markdown, s.endpoint, false, true)
	}
	machine := result(len(signals) > 0, "warn")
	r.Assessments = object{
		"machineReadable": object{"signals": signals, "status": machine},
		"textOnly":        object{"html": html, "markdown": md, "llmsTxt": view(llms, s.endpoint, false, true), "status": result(html == "url" || md == "url", "warn")},
		"connection":      object{"outcome": outcome, "status": state},
		"clientNote":      "Discovery cannot prove a client will use a tool.",
	}
	r.add("discovery.mcp.endpoint", machine, "")
	r.add("doctor.never-calls-tools", "pass", "No business tools called")
}

package doctor

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

const catalogPath = "/.well-known/ai-catalog.json"
const aliasPath = "/.well-known/mcp/server-card.json"
const toolPath = "/.well-known/mcp-server-card.json"
const ucpPath = "/.well-known/ucp"

var tokens = regexp.MustCompile(`^[1-9][0-9]*$`)
var date = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func remote(card object, base, preferred string) (string, []any) {
	var first string
	var firstVersions []any
	target := resolve(base, preferred)
	entries := arr(card["remotes"])
	if len(entries) == 0 {
		entries = []any{card["transport"]}
	}
	for _, x := range entries {
		v := obj(x)
		if nonblank(v["url"]) && (!has(v, "type") || v["type"] == "streamable-http") {
			address := resolve(base, str(v["url"]))
			if address == "" {
				continue
			}
			raw, present := v["supportedProtocolVersions"]
			if !present {
				raw, present = card["supportedProtocolVersions"]
			}
			versions := arr(raw)
			if present && versions == nil {
				versions = []any{nil}
			}
			if address == target {
				return address, versions
			}
			if first == "" || origin(first) != origin(base) && origin(address) == origin(base) {
				first, firstVersions = address, versions
			}
		}
	}
	return first, firstVersions
}

func catalogCards(doc object) []object {
	var cards []object
	for i, v := range arr(doc["entries"]) {
		if i >= 64 {
			break
		}
		media, _, _ := strings.Cut(str(obj(v)["type"]), ";")
		if strings.EqualFold(strings.TrimSpace(media), "application/mcp-server-card+json") {
			cards = append(cards, obj(v))
			if len(cards) == 8 {
				break
			}
		}
	}
	return cards
}

var comments = regexp.MustCompile(`(?s)<!--.*?(?:-->|\z)`)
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
		text = comments.ReplaceAllString(text, " ")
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

// Preserve keyword context. An object inside const, or a property called
// "required", does not turn every nested array into a set.
var contractContext = jsonwire.ContractContext

func contractValue(v any, kind string) any {
	switch value := v.(type) {
	case object:
		out := object{}
		for key, item := range value {
			out[key] = contractValue(item, contractContext(kind, key))
		}
		return out
	case []any:
		child := "data"
		if kind == "schema" || kind == "schemas" {
			child = "schema"
		}
		out := make([]any, len(value))
		for i, item := range value {
			out[i] = contractValue(item, child)
		}
		if kind == "values" || kind == "schemas" {
			// Values come from the bounded JSON decoder. Marshal only for
			// ordering, never as a recursively escaped replacement value.
			type keyed struct {
				key   []byte
				value any
			}
			sorted := make([]keyed, len(out))
			for i, item := range out {
				key, _ := json.Marshal(item)
				sorted[i] = keyed{key, item}
			}
			slices.SortFunc(sorted, func(a, b keyed) int { return bytes.Compare(a.key, b.key) })
			for i, item := range sorted {
				out[i] = item.value
			}
		}
		return out
	case float64:
		if value == 0 {
			return float64(0)
		}
	}
	return v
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
		for _, k := range []string{"inputSchema", "outputSchema", "annotations"} {
			kind := "schema"
			if k == "annotations" {
				kind = "data"
			}
			if has(t, k) != has(live, k) || !reflect.DeepEqual(contractValue(t[k], kind), contractValue(live[k], kind)) {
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
	r.add("origin."+label, result(validDocument(plain, label) && validDocument(comparison, label) && bytes.Equal(plain.body, comparison.body) && readable, "fail"), "")
}

func variesByAccept(p page) bool {
	for _, field := range p.headers.Values("Vary") {
		for _, v := range strings.Split(field, ",") {
			name := strings.TrimSpace(v)
			if name == "*" || strings.EqualFold(name, "accept") {
				return true
			}
		}
	}
	return false
}

func (s *site) linkParity(home, head page, d *document) bool {
	if home.media != "text/html" || head.status != 200 || head.media != "text/html" || !variesByAccept(home) || !variesByAccept(head) {
		return false
	}
	areas := map[string]string{"ai-catalog": "aiCatalog", "llms-txt": "llmsTxt", "service-doc": "guides", "mcp": "mcp", "a2a": "a2a"}
	type entry struct{ rel, media, target string }
	records := func(base string, links []link, source string) map[entry]bool {
		all := map[entry]bool{}
		for _, l := range links {
			if l.source != source {
				continue
			}
			if l.rel == "alternate" {
				if l.media != "text/markdown" {
					continue
				}
			} else if area, known := areas[l.rel]; !known || s.disabled(area) {
				continue
			}
			if target := resolve(base, l.href); target != "" {
				all[entry{l.rel, l.media, target}] = true
			}
		}
		return all
	}
	initial := records(home.address, d.links, "head-metadata")
	alternates := 0
	for l := range initial {
		if l.rel == "alternate" {
			alternates++
		}
	}
	if alternates != 1 || !reflect.DeepEqual(initial, records(home.address, d.links, "http-header")) || !reflect.DeepEqual(initial, records(head.address, headerLinks(head.headers), "http-header")) {
		return false
	}
	for _, item := range []entry{
		{"ai-catalog", "application/ai-catalog+json", catalogPath}, {"llms-txt", "text/markdown", "/llms.txt"},
		{"service-doc", "text/html", "/agents"}, {"service-doc", "text/markdown", "/agents.md"}, {"mcp", "", "/mcp"},
	} {
		if s.disabled(areas[item.rel]) {
			continue
		}
		rel := item.rel
		if rel == "service-doc" {
			rel = "-"
		}
		if ref := d.find(rel, item.target, "").href; ref != "" && !initial[entry{item.rel, item.media, ref}] {
			return false
		}
	}
	return true
}

func (s *site) front(r *Report, d *document, home page) string {
	if s.options.Storefront {
		ref := d.find("alternate", "", "text/markdown").href
		alt, _ := s.fetch(resolve(home.address, ref), "GET", http.Header{"Accept": {"text/markdown"}}, true, false, nil, 0)
		linked := ""
		if validDocument(alt, "guides.agents-md") {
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
	if validDocument(md, "guides.agents-md") {
		text = string(md.body)
	}
	r.add("front-door.links", result(s.linkParity(home, head, d), "fail"), "")
	mdHead, _ := s.fetch(s.base, "HEAD", http.Header{"Accept": {"text/markdown"}}, false, false, nil, 0)
	ok := text != "" && mdHead.status == 200 && mdHead.media == "text/markdown" && variesByAccept(md) && variesByAccept(mdHead)
	r.add("front-door.markdown", result(ok, "fail"), "")
	if ok {
		count, other := md.headers.Get("X-Markdown-Tokens"), mdHead.headers.Get("X-Markdown-Tokens")
		state := "warn"
		if len(md.headers.Values("X-Markdown-Tokens")) != 0 || len(mdHead.headers.Values("X-Markdown-Tokens")) != 0 {
			_, err := strconv.ParseUint(count, 10, 53)
			state = result(err == nil && count == other && tokens.MatchString(count) && len(md.headers.Values("X-Markdown-Tokens")) == 1 && len(mdHead.headers.Values("X-Markdown-Tokens")) == 1, "fail")
		}
		r.add("front-door.tokens", state, "")
	}
	return text
}

// A document that answers on the conventional route is reachable, but a
// text-only reader still cannot find it unless the page includes a body link.
func (r *Report) discovery(label, source string, p page, via string) {
	if source == "" {
		if p.status > 0 && p.status < 400 {
			source = "conventional-fallback"
		} else {
			source = via
		}
	}
	if source == "" {
		r.add("discovery."+label, "skip", "")
		return
	}
	r.add("discovery."+label, result(source == "body-link", "warn"), source)
	ok := p.status == 200
	switch label {
	case "guides.agents":
		ok = ok && (p.media == "text/html" || p.media == "application/xhtml+xml")
	case "mcp.endpoint":
		ok = ok || p.status >= 400 && p.status < 500 && p.status != 404
	}
	r.add("fetch."+label, result(ok, "fail"), fmt.Sprintf("HTTP %d", p.status))
}

var htmlGuide = regexp.MustCompile(`<li><code>([^<\s(]+)`)
var mdGuide = regexp.MustCompile(`(?m)^[ \t]*-[ \t]+([A-Za-z0-9_.-]+)(?:[ \t]+\([^\n)]*\))?:`)

func guideMatches(p page, tools map[string]object) bool {
	pattern := mdGuide
	if strings.Contains(p.media, "html") {
		pattern = htmlGuide
	}
	for _, match := range pattern.FindAllSubmatch(p.body, -1) {
		if _, ok := tools[string(match[1])]; !ok {
			return false
		}
	}
	return true
}

func (s *site) guides(r *Report, d *document) (string, page) {
	var guide page
	llms := ""
	for _, f := range []struct{ area, path, label, rel string }{
		{"llmsTxt", "/llms.txt", "llms-txt", "llms-txt"},
		{"guides", "/agents", "guides.agents", ""},
		{"guides", "/agents.md", "guides.agents-md", ""},
		{"a2a", "/.well-known/agent-card.json", "a2a.agent-card", ""},
	} {
		if s.disabled(f.area) {
			r.add("discovery."+f.label, "skip", "Surface disabled")
			continue
		}
		linked := d.find(f.rel, f.path, "")
		ref := linked.href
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
		s.inspectDocument(r, p, f.label, missing == "fail")
		r.discovery(f.label, linked.source, p, "")
		if f.area == "guides" && p.status == 200 {
			guide = p
		}
		if f.area == "llmsTxt" && valid {
			llms = string(p.body)
		}
		if valid && f.path != "/agents" {
			s.cors(r, ref, f.label)
		}
	}
	return llms, guide
}

func hasRemote(card object, endpoint string) bool {
	if endpoint == "" {
		return false
	}
	for _, v := range arr(card["remotes"]) {
		ref := str(obj(v)["url"])
		if obj(v)["type"] == "streamable-http" && origin(ref) != "" && resolve(endpoint, ref) == endpoint {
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
		p := s.get(catalogPath, true)
		root := p.document()
		targets := map[string]bool{}
		for i, item := range arr(root["entries"]) {
			if i >= 64 {
				break
			}
			e := obj(item)
			if e["type"] != "application/mcp-server-card+json" {
				continue
			}
			if has(e, "data") {
				if !has(e, "url") && hasRemote(obj(e["data"]), s.endpoint) {
					matched = true
				}
			} else if target := resolve(p.address, str(e["url"])); target != "" && len(targets) < 8 && !targets[target] {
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
	defer s.finishInspection(r)
	home, e := s.fetch(s.base, "GET", http.Header{"Accept": {"text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"}}, false, false, nil, 0)
	if e != nil || home.status >= 300 && home.status < 400 && home.headers.Get("Location") != "" {
		r.Incomplete = true
		r.add("home.reachable", "fail", "Unable to read a bounded response")
		return
	}
	r.add("home.reachable", "pass", "")
	r.add("home.status", result(home.status == 200, "fail"), fmt.Sprintf("HTTP %d", home.status))
	r.add("home.content-type", result(strings.Contains(home.media, "html"), "warn"), "")
	d := parse(home)
	llms, guide := s.guides(r, d)
	markdown := s.front(r, d, home)
	catalog := s.readCatalog(r, d)
	if s.options.FrontDoor && !s.disabled("ucp") && s.hasDiscoverySurface() {
		target := resolve(s.base, ucpPath)
		advertised := catalog.advertisesUCP || d.find("ucp", ucpPath, "").href != ""
		profile, _ := s.fetch(target, "GET", http.Header{"Accept": {"application/json"}}, true, false, nil, 0)
		state, detail := checkProfile(profile, advertised, s.base)
		r.add("front-door.ucp", state, detail)
	}
	if s.disabled("mcp") {
		r.add("discovery.mcp.endpoint", "skip", "Surface disabled")
		r.add("discovery.mcp.tool-card", "skip", "Surface disabled")
		r.add("mcp.handshake", "skip", "")
		r.assess("disabled", nil, "", "", "", false)
		return
	}

	evidence := s.discoverMCP(r, home, d, catalog)
	missing := s.probeEndpoint(r, evidence)
	if s.options.DomainRoot {
		s.domain(r, evidence.alias)
	}
	outcome := s.checkConnection(r, evidence, missing, guide)
	html, md := view(d.text, s.endpoint, evidence.bodyLink, false), "skip"
	if home.status != 200 {
		evidence.signals = []string{}
	}
	if home.status != 200 || !strings.Contains(home.media, "html") {
		html = "unavailable"
	}
	if s.options.FrontDoor {
		md = view(markdown, s.endpoint, false, true)
	}
	llmsView := view(llms, s.endpoint, false, true)
	if s.disabled("llmsTxt") {
		llmsView = "skip"
	}
	r.assess(outcome, evidence.signals, html, md, llmsView, len(s.options.ExpectTools) > 0)
}

func (s *site) finishInspection(r *Report) {
	hasCheck := func(name string) bool {
		return slices.ContainsFunc(r.Checks, func(c Finding) bool { return c.ID == name })
	}
	if s.options.DomainRoot && !hasCheck("domain-root.mcp") {
		r.add("domain-root.mcp", "skip", "")
		r.add("domain-root.alias", "skip", "")
	}
	if s.options.Registry != "" && !hasCheck("registry.mcp") {
		r.add("registry.mcp", "skip", "")
	}
	r.add("doctor.never-calls-tools", "pass", "No business tools called")
	if s.originViolation {
		r.add("network.origin-bound", "fail", "Redirect left the allowed origin")
	}
}

func (s *site) hasDiscoverySurface() bool {
	for _, name := range []string{"llmsTxt", "guides", "aiCatalog", "mcp", "a2a"} {
		if !s.disabled(name) {
			return true
		}
	}
	return false
}

type catalogEvidence struct {
	document      object
	base          string
	pages         map[string]page
	advertised    bool
	advertisesUCP bool
}

func (s *site) readCatalog(r *Report, d *document) catalogEvidence {
	if s.disabled("aiCatalog") {
		r.add("discovery.ai-catalog", "skip", "Surface disabled")
		return catalogEvidence{}
	}
	link := d.find("ai-catalog", catalogPath, "")
	path := link.href
	if path == "" {
		path = catalogPath
	}
	doc := s.get(path, false)
	r.discovery("ai-catalog", link.source, doc, "")
	catalog := doc.document()
	s.inspectDocument(r, doc, "ai-catalog", link.href != "")
	if doc.status == 200 || link.href != "" {
		s.cors(r, path, "ai-catalog")
		r.add("catalog.entries", result(len(arr(catalog["entries"])) > 0, "fail"), "")
	}
	pages, advertisedProfile := s.checkEntries(r, catalog, doc.address)
	return catalogEvidence{
		document: catalog, base: doc.address, pages: pages,
		advertised: link.href != "", advertisesUCP: advertisedProfile,
	}
}

// A reference to a broken card is still evidence of an advertised server.
// Keep it separate from an absent card, which permits the well-known alias.
func (c catalogEvidence) selectRemote(base, home, direct string) (cardRef, address string, versions []any) {
	preferred := resolve(home, direct)
	// A local package can precede the HTTP server in a catalog.
	for _, entry := range catalogCards(c.document) {
		card := obj(entry["data"])
		cardBase := c.base
		if ref := str(entry["url"]); ref != "" {
			cardRef = ref
			card = c.pages[ref].document()
			cardBase = c.pages[ref].address
		}
		candidate, supported := remote(card, cardBase, direct)
		if candidate == "" {
			continue
		}
		if candidate == preferred || address == "" || (origin(address) != origin(base) && origin(candidate) == origin(base)) {
			address, versions = candidate, supported
		}
		if candidate == preferred || direct == "" && origin(address) == origin(base) {
			break
		}
	}
	return cardRef, address, versions
}

type mcpDiscovery struct {
	alias                  page
	direct                 link
	cardRef, address       string
	versions               []any
	toolCard               object
	toolLink, toolRemote   string
	via                    string
	signals                []string
	conventional, bodyLink bool
}

func (s *site) discoverMCP(r *Report, home page, d *document, catalog catalogEvidence) mcpDiscovery {
	direct := d.find("mcp", "/mcp", "")
	cardRef, address, versions := catalog.selectRemote(s.base, home.address, direct.href)
	catalogRemote := address
	aliasPage := s.get(aliasPath, true)
	alias, aliasVersions := remote(aliasPage.document(), aliasPage.address, direct.href)
	if address == "" && cardRef == "" {
		address, versions = alias, aliasVersions
	}
	toolItem := d.find("", toolPath, "")
	toolLink := toolItem.href
	path := toolLink
	if path == "" {
		path = toolPath
	}
	toolPage := s.get(path, false)
	r.discovery("mcp.tool-card", toolItem.source, toolPage, "")
	s.inspectDocument(r, toolPage, "mcp.tool-card", toolLink != "")
	toolCard := toolPage.document()
	target := direct.href
	// A same-origin card identifying the transport is stronger evidence
	// than a plain navigation link to a page such as /docs/mcp.
	if target == "" || address != "" && origin(address) == origin(s.base) && (direct.foreign || direct.rel != "mcp") {
		target = address
	}
	toolRemote, _ := remote(toolCard, toolPage.address, target)
	choice := target
	if choice == "" {
		choice = toolRemote
	}
	conventional := choice == ""
	if conventional {
		choice = resolve(home.address, "mcp")
	}
	s.endpoint = resolve(home.address, choice)
	if direct.href != "" && direct.href != s.endpoint && s.endpoint != "" {
		direct = link{}
	}
	bodyLink := slices.ContainsFunc(d.links, func(l link) bool {
		return l.source == "body-link" && !l.hidden && l.href == s.endpoint
	})
	if bodyLink && direct.href != "" {
		direct.source = "body-link"
	}
	signals := []string{}
	for _, source := range []string{"head-metadata", "http-header"} {
		if slices.ContainsFunc(d.links, func(l link) bool {
			return l.rel == "mcp" && l.source == source && l.href == s.endpoint
		}) {
			signals = append(signals, source)
		}
	}
	if catalogRemote != "" && catalogRemote == s.endpoint && catalog.advertised {
		signals = append(signals, "ai-catalog")
	} else if catalogRemote == "" && toolLink != "" && toolRemote != "" && resolve(s.base, toolRemote) == s.endpoint {
		signals = append(signals, "server-card")
	}
	via := ""
	if catalogRemote != "" {
		via = "ai-catalog"
	} else if address != "" || toolRemote != "" {
		via = toolItem.source
		if via == "" {
			via = "conventional-fallback"
		}
	}
	return mcpDiscovery{
		alias: aliasPage, direct: direct, cardRef: cardRef, address: address, versions: versions,
		toolCard: toolCard, toolLink: toolLink, toolRemote: toolRemote, via: via, signals: signals,
		conventional: conventional, bodyLink: bodyLink,
	}
}

func allowsPost(header http.Header) bool {
	methods := header.Values("Allow")
	if len(methods) == 0 {
		return true // Some POST-only endpoints omit Allow on 405.
	}
	for _, value := range methods {
		for method := range strings.SplitSeq(value, ",") {
			if strings.EqualFold(strings.TrimSpace(method), "POST") {
				return true
			}
		}
	}
	return false
}

// Only an unadvertised conventional endpoint may fall back to the domain root.
func (s *site) probeEndpoint(r *Report, evidence mcpDiscovery) bool {
	if s.endpoint == "" || origin(s.endpoint) != origin(s.base) && !s.options.AllowCrossOrigin {
		r.add("discovery.mcp.endpoint", "skip", "Off-origin endpoint")
		return false
	}
	probe := s.get(s.endpoint, false)
	if evidence.conventional && probe.status == 404 && s.endpoint != resolve(s.base, "/mcp") {
		s.endpoint = resolve(s.base, "/mcp")
		probe = s.get(s.endpoint, false)
	}
	if evidence.conventional && probe.status == http.StatusMethodNotAllowed {
		// Do not infer a POST target from a redirected 405.
		if probe.address == s.endpoint && allowsPost(probe.headers) {
			evidence.via = "conventional-fallback"
		}
	}
	r.discovery("mcp.endpoint", evidence.direct.source, probe, evidence.via)
	return evidence.direct.source == "" && evidence.via == "" &&
		(probe.status == 0 || probe.status == 404 || probe.status == 405 || probe.status >= 500)
}

func (s *site) checkConnection(r *Report, evidence mcpDiscovery, missing bool, guide page) string {
	switch {
	case s.endpoint == "" || evidence.direct.href == "" && evidence.cardRef != "" && evidence.address == "":
		r.add("mcp.handshake", "fail", "Invalid or unavailable advertised server card or endpoint")
		return "handshake-failed"
	case missing:
		r.add("mcp.handshake", "skip", "No MCP endpoint advertised or found")
		if len(s.options.ExpectTools) > 0 {
			r.add("mcp.expected-tools", "fail", "")
		}
		return "no-endpoint"
	case origin(s.endpoint) != origin(s.base) && !s.options.AllowCrossOrigin:
		if evidence.address != "" || evidence.toolRemote != "" {
			r.add("mcp.connection-card", "warn", "Off-origin endpoint")
		}
		r.add("mcp.handshake", "skip", "Off-origin endpoint")
		if s.options.Registry != "" {
			r.add("registry.mcp", "fail", "Cannot verify an off-origin endpoint")
		}
		if len(s.options.ExpectTools) > 0 {
			r.add("mcp.expected-tools", "fail", "")
		}
		return "off-origin"
	}

	tools := inspectMCP(r, &rpc{wire: s}, s.options.ExpectTools, false, nil)
	outcome := s.listingOutcome(r)
	if evidence.cardRef != "" || evidence.address != "" {
		versions := evidence.versions
		ok := evidence.address == s.endpoint && !slices.ContainsFunc(versions, func(v any) bool { return !nonblank(v) }) &&
			(len(versions) == 0 || slices.Contains(versions, r.Handshake["protocolVersion"]))
		r.add("mcp.connection-card", result(ok, "fail"), "")
	}
	if outcome == "ready" && guide.status == 200 {
		r.add("guide.tools-match", result(guideMatches(guide, tools), "fail"), "")
	}
	if outcome == "ready" && (evidence.toolCard != nil || evidence.toolLink != "") {
		match := toolsEqual(arr(evidence.toolCard["tools"]), tools) &&
			(evidence.toolRemote == "" || resolve(s.base, evidence.toolRemote) == s.endpoint)
		r.add("mcp.tool-card-matches", result(match, "fail"), "")
	}
	if name := s.options.Registry; name != "" {
		registry := "https://registry.modelcontextprotocol.io/v0.1/servers/" + url.PathEscape(name) + "/versions/latest"
		reg, _ := s.fetch(registry, "GET", nil, true, true, nil, 0)
		r.add("registry.mcp", result(activeListing(reg.document(), name, s.endpoint), "fail"), "")
	}
	return outcome
}

func (s *site) listingOutcome(r *Report) string {
	skipped := false
	for _, f := range r.Checks {
		if f.ID != "mcp.tools-list" {
			continue
		}
		switch f.Status {
		case "pass", "warn":
			return "ready"
		case "skip":
			skipped = true
		}
	}
	switch {
	case skipped:
		return "no-tools"
	case s.denied == 401:
		return "unauthorized"
	case s.denied == 403:
		return "forbidden"
	case r.Handshake != nil:
		return "listing-failed"
	default:
		return "handshake-failed"
	}
}

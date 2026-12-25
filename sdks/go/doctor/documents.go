package doctor

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

const connectionMedia = "application/mcp-server-card+json"
const agentMedia = "application/a2a-agent-card+json"

var declaredMedia = regexp.MustCompile(`^[a-z0-9+!#$&^_.-]+/[a-z0-9+!#$&^_.-]+$`)
var mediaID = regexp.MustCompile(`[^a-z0-9+.-]+`)
var errorText = regexp.MustCompile(`(?i)^(?:40[134]|5\d\d|access denied|forbidden|not found|internal server error)\b`)
var markupStart = regexp.MustCompile(`(?i)^(?:<!doctype\s+html|<(?:html|head|title|body|form)\b)`)
var htmlComment = regexp.MustCompile(`(?s)<!--.*?(?:-->|\z)`)

func validDocument(p page, key string) bool {
	if p.status != 200 || strings.TrimSpace(string(p.body)) == "" {
		return false
	}
	switch key {
	case "guides.agents":
		if p.media != "text/html" {
			return false
		}
		body := strings.TrimSpace(parse(p).text)
		return body != "" && !errorText.MatchString(body)
	case "guides.agents-md", "llms-txt":
		body := strings.TrimSpace(htmlComment.ReplaceAllString(string(p.body), " "))
		return p.media == "text/markdown" && body != "" && !markupStart.MatchString(body)
	case "ai-catalog":
		return p.media == "application/ai-catalog+json" && len(arr(p.document()["entries"])) > 0
	case "mcp.tool-card":
		return p.media == connectionMedia && arr(p.document()["tools"]) != nil
	case "a2a.agent-card":
		v := p.document()
		return p.media == agentMedia && nonblank(v["name"]) && arr(v["skills"]) != nil
	case "mcp.connection-card":
		if p.media != connectionMedia {
			return false
		}
		v := p.document()
		if nonblank(obj(v["transport"])["url"]) {
			return true
		}
		for _, m := range arr(v["remotes"]) {
			if nonblank(obj(m)["url"]) {
				return true
			}
		}
	}
	return false
}

func (s *site) inspectDocument(r *Report, p page, key string, advertised bool) {
	if !s.options.FrontDoor || !advertised && p.status != 200 {
		return
	}
	id := "front-door.document." + key
	count := 1
	for _, f := range r.Checks {
		if id == f.ID || strings.HasPrefix(f.ID, id+".") {
			count++
		}
	}
	if count > 1 {
		id += fmt.Sprintf(".%d", count)
	}
	r.add(id, result(validDocument(p, key), "fail"), fmt.Sprintf("HTTP %d", p.status))
}

func (s *site) checkEntries(r *Report, catalog object, path string) (map[string]page, bool) {
	pages := map[string]page{}
	cached := map[string]page{}
	advertised := false
	base := resolve(s.base, path)
	for i, raw := range arr(catalog["entries"]) {
		if i >= 64 {
			r.add("catalog.limit", "warn", "Checked the first 64 entries only")
			break
		}
		v := obj(raw)
		ref, media := str(v["url"]), linkMedia(str(v["type"]))
		if ref == "" || media == "" {
			continue
		}
		if len(media) > 128 || !declaredMedia.MatchString(media) {
			r.add("catalog.entry.invalid", "fail", "")
			continue
		}
		key := "catalog.entry." + mediaID.ReplaceAllString(media, "-")
		address := resolve(base, ref)
		target, err := url.Parse(address)
		if err != nil || address == "" {
			r.add(key, "fail", "Invalid catalog URL")
			continue
		}
		path := target.Path
		if path == ucpPath {
			advertised = advertised || address == resolve(s.base, ucpPath)
			continue
		}
		if s.disabled("mcp") && (media == connectionMedia || strings.HasSuffix(path, "/mcp") || strings.HasSuffix(path, aliasPath) || strings.HasSuffix(path, toolPath)) ||
			s.disabled("a2a") && (media == agentMedia || strings.HasSuffix(path, "/agent-card.json") || strings.HasSuffix(path, "/agent.json")) ||
			s.disabled("llmsTxt") && strings.HasSuffix(path, "/llms.txt") ||
			s.disabled("guides") && (strings.HasSuffix(path, "/agents") || strings.HasSuffix(path, "/agents.md")) {
			continue
		}
		p, ok := cached[address]
		if !ok {
			p = s.get(address, false)
			cached[address] = p
		}
		r.add(key, result(p.status == 200 && p.media == media, "fail"), fmt.Sprintf("HTTP %d", p.status))
		if media == connectionMedia {
			pages[ref] = p
			s.inspectDocument(r, p, "mcp.connection-card", true)
			s.cors(r, address, "mcp.connection-card")
		} else if media == agentMedia && address != resolve(s.base, "/.well-known/agent-card.json") {
			s.inspectDocument(r, p, "a2a.agent-card", true)
			s.cors(r, address, "a2a.agent-card")
		}
	}
	return pages, advertised
}

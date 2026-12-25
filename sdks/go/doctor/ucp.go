package doctor

// Structural validation only. Profile URLs and arbitrary key material never
// leave this check, even in diagnostics.
import (
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
)

var ucpName = regexp.MustCompile(`^[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]*[a-z0-9_])?)+$`)

func dated(value any) bool {
	s := str(value)
	if !date.MatchString(s) {
		return false
	}
	_, err := time.Parse(time.DateOnly, s)
	return err == nil
}

func secureProfileURL(value any, namespace, local string) bool {
	raw := str(value)
	if raw == "" || strings.IndexFunc(raw, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) || r == '\\' }) >= 0 {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil {
		return false
	}
	if _, err = url.PathUnescape(raw); err != nil {
		return false
	}
	if u.Scheme != "https" {
		return local != "" && u.Scheme == "http" && slices.Contains([]string{"127.0.0.1", "localhost", "::1"}, strings.ToLower(u.Hostname())) && origin(local) == origin(raw)
	}
	if namespace == "" {
		return true
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if !strings.Contains(host, ".") || strings.Trim(host, "0123456789.") == "" {
		return false
	}
	parts := strings.Split(host, ".")
	slices.Reverse(parts)
	return strings.HasPrefix(namespace+".", strings.Join(parts, ".")+".")
}

func profileKeys(value any) bool {
	keys := arr(value)
	if keys == nil {
		return false
	}
	seen := map[string]bool{}
	for _, v := range keys {
		k := obj(v)
		id, kind := str(k["kid"]), str(k["kty"])
		if !nonblank(id) || seen[id] || !nonblank(kind) {
			return false
		}
		seen[id] = true
		for _, secret := range []string{"d", "p", "q", "dp", "dq", "qi", "oth", "k"} {
			if has(k, secret) {
				return false
			}
		}
		if kind == "EC" && !nonblank(k["y"]) || (kind == "EC" || kind == "OKP") && (!nonblank(k["x"]) || !nonblank(k["crv"])) {
			return false
		}
	}
	return true
}

func checkProfile(p page, advertised bool, base string) (string, string) {
	if !advertised && (p.status != 200 || p.media == "text/html" || p.media == "application/xhtml+xml") {
		return "skip", "no public UCP profile detected"
	}
	if p.status == 0 {
		return "fail", "advertised profile could not be read within the request limits"
	}
	if p.status != 200 {
		return "fail", fmt.Sprintf("HTTP %d at /.well-known/ucp", p.status)
	}
	if p.media != "application/json" {
		return "fail", "expected application/json"
	}
	data := p.document()
	if data == nil {
		return "fail", "invalid JSON"
	}
	profile := obj(data["ucp"])
	revision := str(profile["version"])
	if !dated(revision) {
		return "fail", "expected a dated ucp.version"
	}
	for _, field := range []string{"keys", "signing_keys"} {
		if has(data, field) && !profileKeys(data[field]) {
			return "fail", "expected public keys with unique key IDs in " + field
		}
	}
	if revision != "2026-04-08" && revision != "2026-08-25" {
		return "warn", "unverified UCP revision " + revision
	}
	if has(profile, "supported_versions") {
		older := obj(profile["supported_versions"])
		const issue = "ucp.supported_versions must map older revisions to HTTPS profile URLs"
		if older == nil {
			return "fail", issue
		}
		for v, ref := range older {
			if !dated(v) || v >= revision || !secureProfileURL(ref, "", "") {
				return "fail", issue
			}
		}
	}
	bindings := []string{}
	capabilities := 0
	for _, field := range []string{"services", "capabilities", "payment_handlers"} {
		if field == "capabilities" && !has(profile, field) {
			continue
		}
		registry := obj(profile[field])
		if registry == nil {
			return "fail", "expected a ucp." + field + " object"
		}
		for name, raw := range registry {
			if !ucpName.MatchString(name) || len(arr(raw)) == 0 {
				return "fail", "expected reverse-domain names and declaration arrays in ucp." + field
			}
			for _, v := range arr(raw) {
				item := obj(v)
				if !dated(item["version"]) {
					return "fail", "invalid declaration or component version in ucp." + field
				}
				if has(item, "config") && obj(item["config"]) == nil {
					return "fail", "invalid config in ucp." + field
				}
				if has(item, "spec") && !secureProfileURL(item["spec"], "", "") {
					return "fail", "expected an HTTPS spec URL in ucp." + field
				}
				if has(item, "schema") && !secureProfileURL(item["schema"], name, "") {
					return "fail", "invalid schema URL or namespace authority in ucp." + field
				}
				switch field {
				case "services":
					t := str(item["transport"])
					if !slices.Contains([]string{"rest", "mcp", "a2a", "embedded"}, t) {
						return "fail", "invalid service transport"
					}
					if (t != "embedded" || has(item, "endpoint")) && !secureProfileURL(item["endpoint"], "", base) {
						return "fail", "expected an HTTPS service endpoint"
					}
					if !slices.Contains(bindings, t) {
						bindings = append(bindings, t)
					}
				case "capabilities":
					if revision == "2026-08-25" && !has(item, "schema") {
						return "fail", "missing capability schema URL"
					}
					if has(item, "extends") {
						parents := arr(item["extends"])
						if parents == nil {
							parents = []any{item["extends"]}
						}
						if len(parents) == 0 || slices.ContainsFunc(parents, func(p any) bool { return !ucpName.MatchString(str(p)) }) {
							return "fail", "invalid capability extends declaration"
						}
					}
					capabilities++
				case "payment_handlers":
					if !nonblank(item["id"]) {
						return "fail", "missing payment handler ID"
					}
				}
			}
		}
	}
	if len(bindings) == 0 {
		bindings = []string{"none"}
	}
	slices.Sort(bindings)
	return "pass", fmt.Sprintf("UCP %s, capability declarations: %d, transports: %s", revision, capabilities, strings.Join(bindings, ", "))
}

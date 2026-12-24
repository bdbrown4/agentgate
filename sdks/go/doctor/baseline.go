package doctor

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf16"
)

// BaselineOptions identifies one caller profile. Authenticated capture requires
// Endpoint. Comparison always pins requests to the reviewed endpoint.
type BaselineOptions struct {
	Profile  string
	Timeout  time.Duration
	Endpoint string
	Headers  http.Header
}

// Baseline is a private version-1 contract. Call MarshalJSON through encoding/json
// to serialize it. CompareBaseline validates the exact wire fields before use.
type Baseline = map[string]any

// BaselineError carries a redacted diagnostic safe for CLI output.
type BaselineError struct{ Status, Reason string }

func (e *BaselineError) Error() string { return e.Reason }

type evidence struct {
	pin, card, endpoint, session, blocked string
	info                                  object
	tools                                 map[string]object
}

var (
	pinnedPath      = regexp.MustCompile(`^[a-zA-Z0-9._~/-]+$`)
	shortName       = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,128}$`)
	profileName     = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)
	softwareVersion = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}$`)
	softwareName    = regexp.MustCompile(`^[a-zA-Z0-9_.@/ -]{1,200}$`)
	fingerprint     = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
	printable       = regexp.MustCompile(`^[ -~]+$`)
	hintFields      = []string{"readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"}
)

func pinnedURL(raw string) string {
	s := resolve("", raw)
	u, err := url.Parse(s)
	if s == "" || err != nil || u.Port() == "0" || !pinnedPath.MatchString(u.EscapedPath()) || strings.Contains(u.Path, "//") ||
		(raw != origin(s) && raw != s) || (u.Scheme != "https" && !slices.Contains([]string{"localhost", "127.0.0.1", "::1"}, u.Hostname())) {
		return ""
	}
	for _, segment := range strings.Split(u.Path, "/") {
		if segment == "." || segment == ".." {
			return ""
		}
	}
	return s
}

// Compare UTF-16 code units so supplementary characters sort exactly as in JS.
func ordinal(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}
func quote(s string) string {
	var out strings.Builder
	out.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"', '\\':
			out.WriteByte('\\')
			out.WriteRune(r)
		case '\n':
			out.WriteString(`\n`)
		case '\t':
			out.WriteString(`\t`)
		case '\r':
			out.WriteString(`\r`)
		case '\f':
			out.WriteString(`\f`)
		case '\b':
			out.WriteString(`\b`)
		default:
			if r < 32 {
				fmt.Fprintf(&out, `\u%04x`, r)
			} else {
				out.WriteRune(r)
			}
		}
	}
	out.WriteByte('"')
	return out.String()
}

// inputs come from bounded, validated JSON decoding; schema keyword sets are
// unordered, whereas arrays inside const and prefixItems preserve order.
func canonical(v any, kind string) string {
	switch value := v.(type) {
	case string:
		return quote(value)
	case object:
		parts := make([]string, 0, len(value))
		for _, key := range slices.SortedFunc(maps.Keys(value), ordinal) {
			parts = append(parts, quote(key)+":"+canonical(value[key], contractContext(kind, key)))
		}
		return "{" + strings.Join(parts, ",") + "}"
	case []any:
		child := "data"
		if kind == "schema" || kind == "schemas" {
			child = "schema"
		}
		parts := make([]string, len(value))
		for i, item := range value {
			parts[i] = canonical(item, child)
		}
		if kind == "schemas" || kind == "values" {
			slices.SortFunc(parts, ordinal)
		}
		return "[" + strings.Join(parts, ",") + "]"
	case float64:
		if value == 0 {
			return "0"
		}
	}
	raw, _ := json.Marshal(v)
	return string(raw)
}

func digest(v any, kind string) string {
	return fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(canonical(v, kind))))
}
func textDigest(m object, key string) any {
	if !has(m, key) {
		return nil
	}
	if !hasString(m, key) {
		return ""
	} // Rejected by validBaseline.
	return digest(m[key], "data")
}
func toolDigest(name string, t object) object {
	out := object{"name": name, "inputSchema": digest(t["inputSchema"], "schema"), "outputSchema": nil,
		"description": textDigest(t, "description"), "title": textDigest(t, "title"), "annotations": nil}
	if has(t, "outputSchema") {
		out["outputSchema"] = digest(t["outputSchema"], "schema")
	}
	if a := obj(t["annotations"]); a != nil {
		rest := maps.Clone(a)
		hints := object{}
		for _, k := range hintFields {
			hints[k] = a[k]
			delete(rest, k)
		}
		hints["other"] = digest(rest, "data")
		out["annotations"] = hints
	}
	return out
}

func exactKeys(v object, keys string) bool {
	ks := strings.Fields(keys)
	return len(v) == len(ks) && !slices.ContainsFunc(ks, func(k string) bool { return !has(v, k) })
}
func optionalMatch(v any, re *regexp.Regexp) bool { return v == nil || re.MatchString(str(v)) }
func validBaseline(b object) bool {
	if !exactKeys(b, "kind schemaVersion normalizationVersion agentgate siteUrl endpoint profile auth serverName serverVersion registryVersion protocolVersion instructions tools") ||
		b["kind"] != "agentgate-baseline" || b["schemaVersion"] != float64(1) || b["normalizationVersion"] != float64(1) ||
		!softwareVersion.MatchString(str(b["agentgate"])) || !softwareVersion.MatchString(str(b["protocolVersion"])) ||
		!profileName.MatchString(str(b["profile"])) || !slices.Contains([]string{"authorization", "x-api-key", "anonymous"}, str(b["auth"])) ||
		!optionalMatch(b["serverName"], softwareName) || !optionalMatch(b["serverVersion"], softwareVersion) || b["registryVersion"] != nil ||
		!optionalMatch(b["instructions"], fingerprint) {
		return false
	}
	site, endpoint := pinnedURL(str(b["siteUrl"])), pinnedURL(str(b["endpoint"]))
	if site == "" || site != b["siteUrl"] || endpoint != b["endpoint"] || origin(site) != origin(endpoint) {
		return false
	}
	items := arr(b["tools"])
	if items == nil || len(items) > 4096 {
		return false
	}
	seen := map[string]bool{}
	for _, v := range items {
		t := obj(v)
		name := str(t["name"])
		if !exactKeys(t, "name inputSchema outputSchema description title annotations") || !shortName.MatchString(name) || seen[name] ||
			!fingerprint.MatchString(str(t["inputSchema"])) || !optionalMatch(t["outputSchema"], fingerprint) ||
			!optionalMatch(t["description"], fingerprint) || !optionalMatch(t["title"], fingerprint) {
			return false
		}
		seen[name] = true
		if t["annotations"] != nil {
			a := obj(t["annotations"])
			if !exactKeys(a, "readOnlyHint destructiveHint idempotentHint openWorldHint other") || !fingerprint.MatchString(str(a["other"])) {
				return false
			}
			for _, k := range hintFields {
				if _, ok := a[k].(bool); !ok && a[k] != nil {
					return false
				}
			}
		}
	}
	return true
}

func sensitive(labels []string, secrets ...string) bool {
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		for _, label := range labels {
			if label == secret || len(secret) >= 4 && strings.Contains(label, secret) {
				return true
			}
		}
	}
	return false
}

func inconclusive(s string) *BaselineError { return &BaselineError{"inconclusive", s} }
func blocked(s string) *BaselineError      { return &BaselineError{"blocked", s} }

// CaptureBaseline reads the advertised contract without calling any tool.
func CaptureBaseline(ctx context.Context, target string, o BaselineOptions) (Baseline, error) {
	return collect(ctx, target, o, nil)
}
func collect(ctx context.Context, target string, o BaselineOptions, prior object) (Baseline, error) {
	site, pin := pinnedURL(target), pinnedURL(o.Endpoint)
	if site == "" || !profileName.MatchString(o.Profile) || o.Endpoint != "" && pin == "" || len(o.Headers) > 1 {
		return nil, inconclusive("expected a fixed site, short profile name and at most one credential header")
	}
	auth, secret := "anonymous", ""
	headers := http.Header{}
	for k, values := range o.Headers {
		auth = strings.ToLower(k)
		if (auth != "authorization" && auth != "x-api-key") || len(values) != 1 || !printable.MatchString(values[0]) || strings.TrimSpace(values[0]) == "" {
			return nil, inconclusive("expected one Authorization or X-API-Key header")
		}
		secret = strings.TrimSpace(values[0])
		headers.Set(auth, secret)
		if _, token, ok := strings.Cut(secret, " "); ok && auth == "authorization" {
			secret = strings.TrimSpace(token)
		}
	}
	ids := []string{o.Profile, site}
	if prior != nil {
		if prior["profile"] != o.Profile || prior["auth"] != auth || prior["siteUrl"] != site ||
			pin != "" && pin != prior["endpoint"] {
			return nil, inconclusive("site, endpoint pin or caller profile differs")
		}
		pin = str(prior["endpoint"])
		for _, v := range arr(prior["tools"]) {
			ids = append(ids, str(obj(v)["name"]))
		}
	}
	if pin != "" && origin(pin) != origin(site) || len(headers) > 0 && pin == "" || sensitive(append(ids, pin), secret) {
		return nil, inconclusive("use a fixed same-origin endpoint and safe identifiers")
	}
	evidence := &evidence{pin: pin, card: strings.TrimSuffix(site, "/") + toolPath}
	report, err := inspectSite(ctx, site, SiteOptions{Options: Options{Timeout: o.Timeout}, Headers: headers}, evidence)
	if err != nil {
		return nil, inconclusive("could not collect a valid MCP contract")
	}
	if evidence.blocked != "" {
		return nil, blocked(evidence.blocked)
	}
	if pin != "" && evidence.endpoint != "" && evidence.endpoint != pin {
		return nil, blocked("MCP endpoint changed")
	}
	if report.Incomplete || report.Handshake == nil || evidence.tools == nil {
		return nil, inconclusive("incomplete MCP evidence")
	}
	if !report.OK {
		return nil, blocked("Doctor checks failed. Run Doctor to review the findings.")
	}
	info := evidence.info
	server := obj(info["serverInfo"])
	if server == nil {
		server = obj(obj(info["_meta"])["io.modelcontextprotocol/serverInfo"])
	}
	names := slices.Sorted(maps.Keys(evidence.tools))
	tools := make([]any, len(names))
	for i, name := range names {
		tools[i] = toolDigest(name, evidence.tools[name])
	}
	b := object{"kind": "agentgate-baseline", "schemaVersion": float64(1), "normalizationVersion": float64(1), "agentgate": Version,
		"siteUrl": site, "endpoint": evidence.endpoint, "profile": o.Profile, "auth": auth,
		"serverName": server["name"], "serverVersion": server["version"], "registryVersion": nil,
		"protocolVersion": report.Handshake["protocolVersion"], "instructions": textDigest(info, "instructions"), "tools": tools}
	if !validBaseline(b) || sensitive(append(names, str(b["serverName"]), str(b["serverVersion"]), str(b["protocolVersion"])), secret, evidence.session) {
		return nil, inconclusive("invalid contract or credential material in an identifier")
	}
	return b, nil
}

func changes(previous, current object) []object {
	diff := []object{}
	for _, k := range []string{"serverVersion", "instructions"} {
		if previous[k] != current[k] {
			diff = append(diff, object{"field": k})
		}
	}
	names := map[string]bool{}
	index := func(b object) map[string]object {
		result := map[string]object{}
		for _, v := range arr(b["tools"]) {
			t := obj(v)
			name := str(t["name"])
			names[name] = true
			result[name] = t
		}
		return result
	}
	before, after := index(previous), index(current)
	for _, name := range slices.Sorted(maps.Keys(names)) {
		a, b := before[name], after[name]
		if a == nil || b == nil {
			kind := "removed"
			if a == nil {
				kind = "added"
			}
			diff = append(diff, object{"tool": name, "field": kind})
			continue
		}
		for _, field := range []string{"title", "description", "inputSchema", "outputSchema"} {
			if a[field] != b[field] {
				diff = append(diff, object{"tool": name, "field": field})
			}
		}
		x, y := obj(a["annotations"]), obj(b["annotations"])
		if x["other"] != y["other"] {
			diff = append(diff, object{"tool": name, "field": "annotations"})
		}
		for _, k := range hintFields {
			if x[k] != y[k] {
				diff = append(diff, object{"tool": name, "field": "annotations." + k, "before": x[k], "after": y[k]})
			}
		}
	}
	return diff
}

// CompareBaseline validates a bounded, reviewed JSON file before network I/O.
// The approved bytes are never changed. Only field names and changed hints are returned.
func CompareBaseline(ctx context.Context, target string, approved []byte, o BaselineOptions) map[string]any {
	result := func(state, reason string, diff ...object) object {
		if diff == nil {
			diff = []object{}
		}
		return object{"kind": "agentgate-baseline-comparison", "schemaVersion": 1, "status": state, "reason": reason, "changes": diff, "toolCalls": 0}
	}
	if len(approved) > 4<<20 {
		return result("inconclusive", "baseline exceeds the file limit")
	}
	value, err := decode(approved, false)
	prior := obj(value)
	if err != nil || !validBaseline(prior) {
		return result("inconclusive", "invalid or unsupported baseline")
	}
	live, err := collect(ctx, target, o, prior)
	if err != nil {
		if e, ok := err.(*BaselineError); ok {
			return result(e.Status, e.Reason)
		}
		return result("inconclusive", "could not collect a valid MCP contract")
	}
	if prior["serverName"] != live["serverName"] {
		return result("blocked", "server identity changed", object{"field": "serverName"})
	}
	if prior["protocolVersion"] != live["protocolVersion"] {
		return result("review", "negotiated protocol changed. Review before comparing contracts.", object{"field": "protocolVersion"})
	}
	if diff := changes(prior, live); len(diff) > 0 {
		return result("review", "MCP contract changed", diff...)
	}
	return result("pass", "MCP contract matches")
}

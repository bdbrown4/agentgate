package gateway

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

//go:embed governance.schema.json
var governanceSchemaBytes []byte
var governanceSchema = func() Object {
	var schema Object
	if json.Unmarshal(governanceSchemaBytes, &schema) != nil {
		panic("invalid embedded governance schema")
	}
	return schema
}()
var invalidReport = errors.New("invalid AgentGate governance report")
var policyLabel = regexp.MustCompile(`^[a-zA-Z0-9_.:*-]{1,200}$`)
var policyAreas = []string{"transport", "authentication", "browser", "approvals", "quota", "hooks"}
var policyGroups = []struct{ area, key string }{
	{"tools", "name"}, {"prompts", "name"}, {"resources", "id"}, {"skills", "id"}, {"declarations", "tool"},
}

func evidenceTime() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

// GovernanceCounter holds anonymous event totals for one process.
type GovernanceCounter struct {
	mu        sync.Mutex
	start     string
	saturated bool
	counts    map[string]int64
}

func NewGovernanceCounter() *GovernanceCounter {
	return &GovernanceCounter{start: evidenceTime(), counts: map[string]int64{"request": 0, "tool_call": 0, "approval": 0, "a2a_message": 0}}
}
func (counter *GovernanceCounter) OnEvent(event Object) {
	counter.mu.Lock()
	defer counter.mu.Unlock()
	key := str(event["type"])
	if v, ok := counter.counts[key]; ok {
		if v == 9007199254740991 {
			counter.saturated = true
		} else {
			counter.counts[key]++
		}
	}
}
func (counter *GovernanceCounter) Snapshot() Object {
	counter.mu.Lock()
	defer counter.mu.Unlock()
	counts := Object{}
	for k, v := range counter.counts {
		counts[k] = v
	}
	return Object{"source": "onEvent", "coverage": "single-worker", "startedAt": counter.start, "endedAt": evidenceTime(), "saturated": counter.saturated, "counts": counts}
}

func evidenceHash(text string) string {
	d := sha256.Sum256([]byte(text))
	return "#" + hex.EncodeToString(d[:])
}
func policyID(value string) string {
	if policyLabel.MatchString(value) {
		return value
	}
	return evidenceHash(value)
}
func policySetHash(items []string) string {
	sorted := append([]string{}, items...)
	slices.SortFunc(sorted, func(a, b string) int { return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b))) })
	s, _ := jsonwire.Stable(slices.Compact(sorted))
	return evidenceHash(s)
}
func normalizedScopes(items []string) []string {
	out := make([]string, 0, len(items))
	for _, item := range items {
		out = append(out, policyID(item))
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// GovernanceOptions contains private review labels, declarations and optional aggregate counts.
type GovernanceOptions struct {
	Deployment, Release string
	Declarations        []Object
	Activity            Object
}

func (g *Gateway) policyBindings() (Object, Object, bool, error) {
	var approval, quota Object
	var wildcard bool
	if g.opts.Approvals != nil {
		gate, ok := g.opts.Approvals.(*ApprovalGate)
		if !ok {
			return nil, nil, false, invalidReport
		}
		a := gate.opts
		rule := "none"
		switch {
		case a.Required != nil:
			rule = "dynamic"
		case slices.Contains(a.Require, "*"):
			rule = "all"
		case len(a.Require) > 0:
			rule = "listed"
		}
		approval = Object{"require": rule, "ttlMs": a.TTL.Milliseconds(), "authenticateApprover": a.AuthenticateApprover != nil,
			"separateRequester": a.SeparateRequester, "allowAnonymousDecisions": a.AllowAnonymousDecisions}
	}
	if g.opts.RateLimit != nil {
		limit, ok := g.opts.RateLimit.(*RateLimiter)
		if !ok {
			return nil, nil, false, invalidReport
		}
		q := limit.opts
		quota = Object{"max": q.Max, "windowMs": q.Window.Milliseconds(), "trustProxy": q.TrustProxy, "storeConfigured": q.Store != nil}
	}
	if g.opts.OAuth != nil {
		server, ok := g.opts.OAuth.(*OAuthServer)
		if !ok {
			return nil, nil, false, invalidReport
		}
		wildcard = server.conf.AllowWildcardScope
	}
	return approval, quota, wildcard, nil
}

// Capture immutable entries and owners under the same read lock. No handler, matcher or verifier runs.
func (g *Gateway) policyEntries(area, mode string) []Object {
	registry := g.registry(area)
	registry.mu.RLock()
	defer registry.mu.RUnlock()
	rows := make([]Object, 0, len(registry.order))
	for _, key := range registry.order {
		e := registry.entries[key]
		row := Object{"owner": policyID(registry.owners[key])}
		if area != "skills" {
			row["consistent"] = true
			row["scopes"] = normalizedScopes(e.scopes)
		}
		switch area {
		case "skills":
			row["id"] = policyID(key)
		case "resources":
			row["id"] = evidenceHash(key)
		default:
			row["name"] = policyID(key)
		}
		if area == "tools" {
			anno := obj(e.info["annotations"])
			title, ok := e.info["title"].(string)
			if !ok {
				title, ok = anno["title"].(string)
			}
			row["titleDigest"] = nil
			if ok {
				row["titleDigest"] = evidenceHash(title)
			}
			row["readOnlyHint"] = anno["readOnlyHint"]
			flag := e.info["requiresApproval"] == true
			row["requiresApproval"] = flag
			row["access"] = "legacy"
			if len(e.scopes) > 0 {
				row["access"] = "scoped"
			} else if e.info["public"] == true {
				row["access"] = "public"
			}
			row["approval"] = "none"
			if flag || mode == "all" || mode == "listed" && slices.Contains(g.opts.Approvals.(*ApprovalGate).opts.Require, key) {
				row["approval"] = "required"
			} else if mode == "dynamic" {
				row["approval"] = "conditional"
			}
		}
		rows = append(rows, row)
	}
	return rows
}

// BuildGovernanceReport captures a private local policy snapshot. Custom services without inspectable policy fail closed.
func (g *Gateway) BuildGovernanceReport(labels GovernanceOptions) (Object, error) {
	o := g.opts
	approvals, quota, wildcard, err := g.policyBindings()
	if err != nil {
		return nil, err
	}
	policy := Object{
		"transport":      Object{"mcp": g.enabled("mcp"), "a2a": g.enabled("a2a"), "a2aScopes": normalizedScopes(o.A2A.Scopes), "explicitToolPolicy": !o.AllowImplicitPolicy},
		"authentication": Object{"required": o.Required, "staticKeys": len(g.keys) > 0, "oauth": o.OAuth != nil, "verify": o.Verify != nil, "authenticators": len(o.Authenticators), "oauthWildcardScope": wildcard},
		"browser":        Object{"corsWildcard": g.origins["*"], "allowPrivateNetwork": o.AllowPrivateNetwork, "originSet": policySetHash(o.Origins), "additionalMcpHosts": policySetHash(o.AllowedHosts)},
		"hooks":          Object{"audit": o.OnEvent != nil, "beforeToolCall": o.Before != nil, "afterToolCall": o.After != nil},
		"approvals":      approvals, "quota": quota,
	}
	for _, area := range []string{"tools", "skills", "resources", "prompts"} {
		policy[area] = g.policyEntries(area, str(approvals["require"]))
	}
	return ReadGovernanceReport(Object{
		"schemaVersion": 1, "kind": "agentgate-governance", "source": "gateway", "agentgate": sdkVersion,
		"deployment": labels.Deployment, "release": labels.Release, "capturedAt": evidenceTime(),
		"policy": policy, "declarations": append([]Object{}, labels.Declarations...), "activity": labels.Activity,
		"limitations": Object{"dynamicRules": "unevaluated", "events": "best-effort", "businessEffects": "unverified"},
	})
}

func governanceRows(report Object, area string) []any {
	if area == "declarations" {
		return list(report[area])
	}
	return list(obj(report["policy"])[area])
}
func canonicalScopes(scopes []any) {
	sort.Slice(scopes, func(i, j int) bool { return str(scopes[i]) < str(scopes[j]) })
}

// ReadGovernanceReport validates shape, unique entries, ownership claims, scope consistency and activity order.
func ReadGovernanceReport(input Object) (Object, error) {
	r := clone(input)
	if Validate(governanceSchema, r, true) != nil {
		return nil, invalidReport
	}
	p := obj(r["policy"])
	transport := obj(p["transport"])
	canonicalScopes(list(transport["a2aScopes"]))
	names := map[string]bool{}
	for _, group := range policyGroups {
		rows := governanceRows(r, group.area)
		ids := map[string]bool{}
		key := func(i int) string { return str(obj(rows[i])[group.key]) }
		for i, row := range rows {
			k := key(i)
			if ids[k] {
				return nil, invalidReport
			}
			ids[k] = true
			if group.area == "tools" {
				names[k] = true
			}
			if group.area == "declarations" && !names[k] {
				return nil, invalidReport
			}
			canonicalScopes(list(obj(row)["scopes"]))
		}
		sort.Slice(rows, func(i, j int) bool { return key(i) < key(j) })
	}
	approvals := obj(p["approvals"])
	mode := str(approvals["require"])
	for _, row := range list(p["tools"]) {
		t := obj(row)
		if (t["access"] == "scoped") != (len(list(t["scopes"])) > 0) || t["consistent"] == true && transport["explicitToolPolicy"] == true && t["access"] == "legacy" {
			return nil, invalidReport
		}
		valid := false
		switch {
		case t["requiresApproval"] == true || mode == "all":
			valid = approvals != nil && t["approval"] == "required"
		case mode == "dynamic":
			valid = t["approval"] == "conditional"
		case mode == "listed":
			valid = t["approval"] != "conditional"
		default:
			valid = t["approval"] == "none"
		}
		if !valid {
			return nil, invalidReport
		}
	}
	if a := obj(r["activity"]); a != nil && str(a["startedAt"]) > str(a["endedAt"]) {
		return nil, invalidReport
	}
	return r, nil
}
func inconsistent(r Object) int {
	n := 0
	for _, area := range []string{"tools", "prompts", "resources"} {
		for _, row := range governanceRows(r, area) {
			if obj(row)["consistent"] == false {
				n++
			}
		}
	}
	return n
}

// SummarizeGovernanceReport returns only aggregate counts and limitations.
func SummarizeGovernanceReport(input Object) (Object, error) {
	r, err := ReadGovernanceReport(input)
	if err != nil {
		return nil, err
	}
	p := obj(r["policy"])
	n := inconsistent(r)
	tools := map[string]int{"total": len(list(p["tools"])), "public": 0, "scoped": 0, "legacy": 0, "approvalRequired": 0, "conditional": 0}
	for _, row := range list(p["tools"]) {
		t := obj(row)
		tools[str(t["access"])]++
		switch t["approval"] {
		case "required":
			tools["approvalRequired"]++
		case "conditional":
			tools["conditional"]++
		}
	}
	result := Object{
		"schemaVersion": 1, "kind": "agentgate-governance-summary", "ok": n == 0, "inconsistent": n,
		"tools": tools, "skills": len(list(p["skills"])), "authenticationRequired": obj(p["authentication"])["required"],
		"explicitToolPolicy": obj(p["transport"])["explicitToolPolicy"], "quota": p["quota"] != nil,
		"declarations": len(list(r["declarations"])), "activity": r["activity"], "limitations": r["limitations"],
	}
	for _, area := range []string{"prompts", "resources"} {
		scoped := 0
		for _, row := range list(p[area]) {
			if len(list(obj(row)["scopes"])) > 0 {
				scoped++
			}
		}
		result[area] = Object{"total": len(list(p[area])), "scoped": scoped}
	}
	return result, nil
}

// CompareGovernanceReports compares normalized policies and declarations, omitting identifying values.
func CompareGovernanceReports(approved, candidate Object) (Object, error) {
	a, err := ReadGovernanceReport(approved)
	if err != nil {
		return nil, err
	}
	b, err := ReadGovernanceReport(candidate)
	if err != nil || a["deployment"] != b["deployment"] {
		return nil, invalidReport
	}
	changes := []Object{}
	change := func(area, field string, n int) {
		for _, row := range changes {
			if row["area"] == area && row["field"] == field {
				row["count"] = row["count"].(int) + n
				return
			}
		}
		changes = append(changes, Object{"area": area, "field": field, "count": n})
	}
	defs := obj(governanceSchema["$defs"])
	fields := func(area string, x, y Object) {
		if x == nil || y == nil {
			if (x == nil) != (y == nil) {
				change(area, "configured", 1)
			}
			return
		}
		for _, key := range asStrings(obj(defs[area])["required"]) {
			if !reflect.DeepEqual(x[key], y[key]) {
				change(area, key, 1)
			}
		}
	}
	for _, area := range policyAreas {
		fields(area, obj(obj(a["policy"])[area]), obj(obj(b["policy"])[area]))
	}
	for _, group := range policyGroups {
		cur := map[string]Object{}
		for _, row := range governanceRows(b, group.area) {
			cur[str(obj(row)[group.key])] = obj(row)
		}
		for _, row := range governanceRows(a, group.area) {
			k := str(obj(row)[group.key])
			if next, ok := cur[k]; ok {
				fields(group.area, obj(row), next)
				delete(cur, k)
			} else {
				change(group.area, "removed", 1)
			}
		}
		if len(cur) > 0 {
			change(group.area, "added", len(cur))
		}
	}
	n := inconsistent(a) + inconsistent(b)
	return Object{"schemaVersion": 1, "kind": "agentgate-governance-diff", "inconsistent": n, "changes": changes, "ok": n == 0 && len(changes) == 0}, nil
}

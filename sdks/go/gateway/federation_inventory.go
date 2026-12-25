package gateway

import (
	"crypto/sha256"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

// FederationReview stores operator labels only. Never include destinations or credentials.
type FederationReview struct {
	Deployment string
	Metadata   map[string]Object
}
type FederationInventory struct {
	mu           sync.Mutex
	review       FederationReview
	plan, report Object
}

var (
	fedLabel    = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9 _.:#-]{0,95}$`)
	fedID       = regexp.MustCompile(`^[a-zA-Z0-9_.:-]{1,160}$`)
	fedSourceID = regexp.MustCompile(`^(mcp|a2a):[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$`)
	fedStamp    = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$`)
	fedHash     = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
	fedProtocol = regexp.MustCompile(`^\d[\d.-]{0,23}$`)
	fedVersion  = regexp.MustCompile(`^v?\d+(\.\d+){0,3}([-+][\w.+-]+)?$`)
)

func fedOrdinal(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}
func fedDigest(text string) string { return fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(text))) }
func fedIdentifier(text string) string {
	if fedID.MatchString(text) {
		return text
	}
	return "#" + fedDigest(text)
}
func fedScopes(items []string) []string {
	out := make([]string, 0, len(items))
	for _, v := range items {
		out = append(out, fedIdentifier(v))
	}
	slices.Sort(out)
	return slices.Compact(out)
}
func fedEncoded(value any) string {
	v, _ := jsonwire.Stable(value)
	return v
}
func NewFederationInventory(review FederationReview) (*FederationInventory, error) {
	if !fedLabel.MatchString(review.Deployment) {
		return nil, invalidFederation
	}
	metadata := map[string]Object{}
	for key, data := range review.Metadata {
		if !fedSourceID.MatchString(key) || data == nil {
			return nil, invalidFederation
		}
		m := Object{"credentialStatus": "unknown", "reviewStatus": "unknown"}
		for k, v := range data {
			switch k {
			case "owner", "reviewRef", "dataClass":
				if !fedLabel.MatchString(str(v)) {
					return nil, invalidFederation
				}
			case "reviewedAt", "expiresAt":
				t, err := time.Parse(time.RFC3339Nano, str(v))
				if err != nil || !fedStamp.MatchString(str(v)) {
					return nil, invalidFederation
				}
				v = t.UTC().Format("2006-01-02T15:04:05.000Z")
			case "credentialStatus":
				if !slices.Contains([]string{"active", "revoked", "not-applicable", "unknown"}, str(v)) {
					return nil, invalidFederation
				}
			case "reviewStatus":
				if !slices.Contains([]string{"approved", "pending", "retired", "unknown"}, str(v)) {
					return nil, invalidFederation
				}
			default:
				continue
			}
			m[k] = v
		}
		metadata[key] = m
	}
	review.Metadata = metadata
	return &FederationInventory{review: review}, nil
}

func (i *FederationInventory) Plan() (Object, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.plan == nil {
		return nil, invalidFederation
	}
	return clone(i.plan), nil
}
func (i *FederationInventory) Snapshot() (Object, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.report == nil {
		return nil, invalidFederation
	}
	return clone(i.report), nil
}
func (i *FederationInventory) Summary() (Object, error) {
	r, e := i.Snapshot()
	if e != nil {
		return nil, e
	}
	entries := list(r["sources"])
	counts := Object{"status": r["status"], "configured": len(entries), "failed": 0, "imported": 0, "disabled": 0}
	for _, row := range entries {
		key := str(obj(row)["status"])
		if v, ok := counts[key].(int); ok && key != "configured" {
			counts[key] = v + 1
		}
	}
	return counts, nil
}
func (s *fedSource) operation(o Options, name string) Object {
	local := s.Namespace + "__" + name
	row := Object{"remoteName": fedIdentifier(name), "localName": fedIdentifier(local), "approval": "not-applicable", "access": "scoped"}
	public, scopes := s.public, s.scopes
	if s.protocol == "mcp" {
		p := s.tools[name]
		public, scopes = p.Public, p.Scopes
		approval := "not-required"
		if a, ok := o.Approvals.(*ApprovalGate); ok {
			if slices.Contains(a.opts.Require, "*") || slices.Contains(a.opts.Require, local) {
				approval = "required"
			} else if a.opts.Required != nil {
				approval = "conditional"
			}
		} else if o.Approvals != nil {
			approval = "conditional"
		}
		if p.RequiresApproval {
			approval = "required"
		}
		row["approval"] = approval
		if p.Annotations != nil {
			hints := maps.Clone(p.Annotations)
			if title, ok := hints["title"].(string); ok {
				row["titleFingerprint"] = fedDigest(title)
				delete(hints, "title")
			}
			row["annotations"] = hints
		}
	}
	if public {
		row["access"] = "public"
	}
	row["scopes"] = fedScopes(scopes)
	return row
}
func (i *FederationInventory) begin(o Options, sources []*fedSource) error {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.report != nil || !fedLabel.MatchString(i.review.Deployment) {
		return invalidFederation
	}
	rows := []Object{}
	for _, s := range sources {
		meta := i.review.Metadata[s.protocol+":"+s.Namespace]
		if meta == nil {
			meta = Object{"credentialStatus": "unknown", "reviewStatus": "unknown"}
		}
		gatewayScopes := []string{}
		var card any
		keys := slices.Sorted(maps.Keys(s.tools))
		if s.protocol == "a2a" {
			gatewayScopes = fedScopes(o.A2A.Scopes)
			card = s.card
			keys = slices.Clone(s.skills)
			slices.SortFunc(keys, fedOrdinal)
		}
		ops := []Object{}
		for _, k := range keys {
			ops = append(ops, s.operation(o, k))
		}
		mode := "unconfigured"
		if s.controls.Check != nil {
			mode = "dynamic"
		} else if s.controls.Enabled != nil {
			mode = "disabled"
			if *s.controls.Enabled {
				mode = "enabled"
			}
		}
		transport := "default"
		if s.controls.AllowedOrigins != nil {
			transport = "restricted-https"
		} else if s.Transport != nil {
			transport = "custom"
		}
		s.recorder = i
		s.record = Object{"protocol": s.protocol, "namespace": s.Namespace, "metadata": meta, "status": "configured",
			"configuredProtocol": s.version, "observedProtocol": nil, "protocolEvidence": "unknown", "reportedVersion": nil,
			"destinationFingerprint": fedDigest(fedEncoded([]any{s.URL, card})), "contractFingerprint": nil,
			"transport": transport, "switchMode": mode, "serviceHeaders": s.Headers != nil, "authenticationRequired": o.Required,
			"gatewayScopes": gatewayScopes, "operations": ops, "lastSwitch": nil, "lastExchange": nil}
		rows = append(rows, s.record)
	}
	i.report = Object{"kind": "agentgate-federation-inventory", "schemaVersion": 1, "agentgate": sdkVersion,
		"deployment": i.review.Deployment, "capturedAt": evidenceTime(), "status": "initializing", "sources": rows}
	i.plan = clone(i.report)
	i.plan["status"] = "planned"
	return nil
}
func (i *FederationInventory) finish(status string) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.report["status"] = status
	for _, row := range i.report["sources"].([]Object) {
		if row["status"] == "configured" {
			row["status"] = map[string]string{"ready": "imported", "failed": "not-imported", "disabled": "disabled"}[status]
		}
	}
}
func (s *fedSource) update(v Object) {
	if s.recorder == nil {
		return
	}
	s.recorder.mu.Lock()
	defer s.recorder.mu.Unlock()
	maps.Copy(s.record, v)
}
func (s *fedSource) versionSeen(protocol, version any, negotiated bool) {
	m := Object{}
	if fedProtocol.MatchString(str(protocol)) {
		m["observedProtocol"] = protocol
		m["protocolEvidence"] = "advertised"
		if negotiated {
			m["protocolEvidence"] = "negotiated"
		}
	}
	if v := str(version); len(v) <= 64 && fedVersion.MatchString(v) {
		m["reportedVersion"] = v
	}
	s.update(m)
}
func fedDepth(x any, n int) bool {
	if n > 128 {
		return false
	}
	for _, v := range obj(x) {
		if !fedDepth(v, n+1) {
			return false
		}
	}
	for _, v := range list(x) {
		if !fedDepth(v, n+1) {
			return false
		}
	}
	return true
}
func (s *fedSource) contract(items []Object) {
	if s.recorder == nil {
		return
	}
	parts := []string{}
	for _, v := range items {
		if has(v, "inputSchema") {
			if !fedDepth(v["inputSchema"], 0) || !fedDepth(v["outputSchema"], 0) {
				return
			}
			var output any
			if has(v, "outputSchema") {
				output = jsonwire.Canonical(v["outputSchema"], "schema", jsonwire.ContractContext)
			}
			parts = append(parts, fedEncoded([]any{v["name"], v["title"], v["description"], jsonwire.Canonical(v["inputSchema"], "schema", jsonwire.ContractContext), output}))
		} else {
			parts = append(parts, fedEncoded([]any{v["id"], v["name"], v["description"], v["tags"]}))
		}
	}
	slices.SortFunc(parts, fedOrdinal)
	s.update(Object{"contractFingerprint": fedDigest(fedEncoded(parts))})
}

func fedOps(row Object) map[string]Object {
	index := map[string]Object{}
	for _, item := range list(row["operations"]) {
		o := obj(item)
		if k, ok := o["localName"].(string); ok {
			index[k] = o
		}
	}
	return index
}
func fedIndex(r Object) (map[string]Object, bool, error) {
	rows, ok := r["sources"].([]any)
	if !ok || r["kind"] != "agentgate-federation-inventory" || r["schemaVersion"] != float64(1) || !fedLabel.MatchString(str(r["deployment"])) ||
		!slices.Contains([]string{"planned", "ready", "disabled", "failed", "initializing"}, str(r["status"])) {
		return nil, false, invalidFederation
	}
	partial := r["status"] != "planned" && r["status"] != "ready"
	index := map[string]Object{}
	for _, val := range rows {
		row := obj(val)
		k := str(row["protocol"]) + ":" + str(row["namespace"])
		if index[k] != nil || !fedSourceID.MatchString(k) || !fedHash.MatchString(str(row["destinationFingerprint"])) ||
			len(list(row["operations"])) == 0 || len(fedOps(row)) != len(list(row["operations"])) {
			return nil, false, invalidFederation
		}
		index[k] = row
		if r["status"] == "planned" {
			partial = partial || row["status"] != "configured"
		} else {
			partial = partial || row["status"] != "imported" || !fedHash.MatchString(str(row["contractFingerprint"]))
		}
	}
	return index, partial, nil
}
func fedAdded(a, b map[string]Object) []string {
	out := []string{}
	for name := range a {
		if b[name] == nil {
			out = append(out, name)
		}
	}
	slices.SortFunc(out, fedOrdinal)
	return out
}

// CompareFederationInventories considers plans separately from observed imports.
func CompareFederationInventories(approved, candidate Object) (Object, error) {
	a, p, e := fedIndex(clone(approved))
	if e != nil {
		return nil, e
	}
	b, q, e := fedIndex(clone(candidate))
	if e != nil || approved["deployment"] != candidate["deployment"] {
		return nil, invalidFederation
	}
	coverage := "imports"
	if approved["status"] == "planned" || candidate["status"] == "planned" {
		coverage = "plan"
	}
	keys := maps.Clone(a)
	maps.Copy(keys, b)
	changes := []Object{}
	review := p || q
	for _, key := range slices.Sorted(maps.Keys(keys)) {
		x, y := a[key], b[key]
		prev, next := fedOps(x), fedOps(y)
		add, remove := fedAdded(next, prev), fedAdded(prev, next)
		fields := []string{}
		mark := func(name string) {
			if !slices.Contains(fields, name) {
				fields = append(fields, name)
			}
			if name != "metadata" {
				review = true
			}
		}
		check := func(name string, l, r Object, props ...string) {
			for _, k := range props {
				if fedEncoded(l[k]) != fedEncoded(r[k]) {
					mark(name)
					break
				}
			}
		}
		if x == nil {
			mark("added")
		} else if y == nil {
			mark("removed")
		} else {
			check("destination", x, y, "destinationFingerprint")
			if len(add)+len(remove) > 0 {
				mark("selection")
			}
			check("access", x, y, "authenticationRequired", "gatewayScopes")
			for _, name := range slices.Sorted(maps.Keys(prev)) {
				l, r := prev[name], next[name]
				if r == nil {
					continue
				}
				check("selection", l, r, "remoteName")
				check("access", l, r, "access", "scopes")
				check("approval", l, r, "approval")
				check("annotations", l, r, "annotations", "titleFingerprint")
			}
			check("transport", x, y, "transport", "serviceHeaders")
			check("switch", x, y, "switchMode")
			check("protocol", x, y, "configuredProtocol")
			if coverage == "imports" {
				check("availability", x, y, "status")
				check("protocol", x, y, "observedProtocol", "protocolEvidence")
				check("contract", x, y, "contractFingerprint")
				check("version", x, y, "reportedVersion")
			}
			check("metadata", x, y, "metadata")
		}
		if len(fields) > 0 {
			changes = append(changes, Object{"protocol": keys[key]["protocol"], "namespace": keys[key]["namespace"], "fields": fields, "addedOperations": add, "removedOperations": remove})
		}
	}
	return Object{"coverage": coverage, "incomplete": p || q, "reviewRequired": review, "changes": changes}, nil
}

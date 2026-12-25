// Package doctor inspects an operator-selected website or trusted local MCP
// executable. It does not call business tools unless a local case file and
// exact tool allowlist are both supplied to CheckStdio.
package doctor

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/internal/release"
	"github.com/bdbrown4/agentgate/sdks/go/registry"
)

// Version is the Go SDK release reported by Doctor.
const Version = release.Version
const modern = "2026-07-28"

var revisions = []string{"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"}
var toolName = regexp.MustCompile(`^[a-zA-Z0-9_.-][a-zA-Z0-9_./:-]{0,127}$`)
var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
var errUsage = errors.New("check Doctor options, target, environment and local case plan")
var errProtocol = errors.New("invalid or rejected MCP exchange")
var errTransport = errors.New("transport unavailable or request deadline reached")
var errLegacy = errors.New("discovery unsupported")

type object = map[string]any

// Options applies to a single inspection. Timeout is per request and defaults
// to five seconds. The supplied context can impose a shorter total deadline.
type Options struct {
	Timeout     time.Duration
	ExpectTools []string
}

type SiteOptions struct {
	Options
	FrontDoor, DomainRoot, Storefront bool
	Disable                           []string
	Registry, Origin                  string
	// Credentials are only used on the requested origin. Domain-root and
	// registry probes are always anonymous.
	Headers http.Header
	// Optional public HTTPS probes never receive caller credentials.
	AllowCrossOrigin bool
	// A nil redirect limit permits three hops. Set zero explicitly to disable.
	MaxRedirects     *int
	MaxResponseBytes int
	MaxDuration      time.Duration
}

type StdioOptions struct {
	Options
	Legacy     bool
	Env        []string
	Cases      string
	AllowTools []string
}

type Finding struct {
	ID              string `json:"id"`
	Status          string `json:"status"`
	Title           string `json:"title"`
	Observed        string `json:"observed"`
	Expected        string `json:"expected"`
	DiscoverySource string `json:"discoverySource,omitempty"`
	Remediation     string `json:"remediation,omitempty"`
}

type Inventory struct {
	Count  int      `json:"count"`
	Listed []string `json:"listed"`
}

// Report includes the requested HTTP target but omits discovered URLs, headers,
// session IDs, child stderr, arguments and results.
type Report struct {
	SchemaVersion int            `json:"schemaVersion"`
	Tool          string         `json:"tool"`
	Engine        string         `json:"engine"`
	AgentGate     string         `json:"agentgate"`
	Transport     string         `json:"transport"`
	URL           string         `json:"url,omitempty"`
	Origin        string         `json:"origin,omitempty"`
	OK            bool           `json:"ok"`
	Incomplete    bool           `json:"incomplete"`
	Checks        []Finding      `json:"checks"`
	Summary       map[string]int `json:"summary"`
	Tools         Inventory      `json:"tools"`
	ToolCalls     int            `json:"toolCalls"`
	Handshake     object         `json:"handshake,omitempty"`
	Assessments   object         `json:"assessments,omitempty"`
	DurationMS    int64          `json:"durationMs"`
}

func (r Report) ExitCode() int {
	if r.Incomplete {
		return 2
	}
	if !r.OK {
		return 1
	}
	return 0
}

func (r *Report) add(id, status, detail string) {
	if status == "fail" {
		r.OK = false
	}
	if detail == "" {
		detail = status
	}
	message := guidance["fallback"]
	for key := id; ; {
		if m, ok := guidance[key]; ok {
			message = m
			break
		}
		i := strings.LastIndexByte(key, '.')
		if i < 0 {
			break
		}
		key = key[:i]
	}
	check := Finding{ID: id, Status: status, Title: message[0], Observed: detail, Expected: message[1]}
	if strings.HasPrefix(id, "discovery.") && slices.Contains([]string{"body-link", "head-metadata", "http-header", "conventional-fallback", "ai-catalog"}, detail) {
		check.DiscoverySource = detail
	}
	if status == "fail" || status == "warn" {
		check.Remediation = message[2]
	}
	r.Checks = append(r.Checks, check)
	r.Summary[status]++
}

func result(pass bool, otherwise string) string {
	if pass {
		return "pass"
	}
	return otherwise
}

func (o *Options) init(ctx context.Context, transport string, duration time.Duration) (context.Context, func(), *Report, error) {
	if o.Timeout == 0 {
		o.Timeout = 5 * time.Second
	}
	if o.Timeout < time.Millisecond || o.Timeout > 120*time.Second {
		return nil, nil, nil, errUsage
	}
	for _, n := range o.ExpectTools {
		if !toolName.MatchString(n) {
			return nil, nil, nil, errUsage
		}
	}
	start := time.Now()
	if transport == "stdio" {
		duration = max(30*time.Second, 2*o.Timeout)
	} else if duration == 0 {
		duration = 30 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, duration)
	r := &Report{SchemaVersion: 1, Tool: "agentgate-doctor", Engine: "go", AgentGate: Version, Transport: transport, OK: true, Tools: Inventory{Listed: []string{}}, Summary: map[string]int{"pass": 0, "warn": 0, "fail": 0, "skip": 0}}
	return ctx, func() {
		if ctx.Err() != nil && !r.Incomplete {
			r.Incomplete = true
			r.add("doctor.transport", "fail", "Inspection interrupted")
		}
		cancel()
		r.DurationMS = time.Since(start).Milliseconds()
	}, r, nil
}

// Check inspects an operator-selected URL with bounded redirects. Off-origin
// public HTTPS reads require explicit opt-in and never carry caller headers.
func Check(ctx context.Context, target string, o SiteOptions) (*Report, error) {
	return inspectSite(ctx, target, o, nil)
}

func inspectSite(ctx context.Context, target string, o SiteOptions, contract *evidence) (*Report, error) {
	u := resolve("", target)
	if u == "" || (o.Registry != "" && !registry.IsName(o.Registry)) {
		return nil, errUsage
	}
	if o.Origin != "" {
		raw := resolve("", o.Origin)
		o.Origin = origin(raw)
		if raw != o.Origin+"/" {
			return nil, errUsage
		}
	}
	targetURL, _ := url.Parse(u)
	if len(o.Headers) != 0 && targetURL.Scheme != "https" && targetURL.Hostname() != "127.0.0.1" && targetURL.Hostname() != "::1" {
		return nil, errUsage
	}
	for _, d := range o.Disable {
		if !slices.Contains([]string{"mcp", "a2a", "guides", "aiCatalog", "llmsTxt", "ucp"}, d) || (d == "mcp" && (len(o.ExpectTools) > 0 || o.Registry != "")) {
			return nil, errUsage
		}
	}
	headers := http.Header{}
	for k, v := range o.Headers {
		k = http.CanonicalHeaderKey(k)
		if (k != "Authorization" && k != "X-Api-Key") || len(v) != 1 || headers.Get(k) != "" || strings.TrimSpace(v[0]) == "" || strings.ContainsAny(v[0], "\r\n") {
			return nil, errUsage
		}
		headers.Set(k, v[0])
	}
	if o.MaxResponseBytes == 0 {
		o.MaxResponseBytes = 512 * 1024
	}
	if o.MaxResponseBytes < 1 || o.MaxResponseBytes > 16<<20 || o.MaxRedirects != nil && (*o.MaxRedirects < 0 || *o.MaxRedirects > 10) || o.MaxDuration < 0 || o.MaxDuration > 10*time.Minute {
		return nil, errUsage
	}
	ctx, done, r, err := o.init(ctx, "http", o.MaxDuration)
	if err != nil {
		return nil, err
	}
	defer done()
	r.URL, r.Origin = u, origin(u)
	h := newSite(ctx, u, o, headers)
	h.contract = contract
	defer h.client.CloseIdleConnections()
	defer h.public.CloseIdleConnections()
	h.inspect(r)
	if r.Assessments == nil {
		outcome := "no-endpoint"
		if r.Incomplete {
			outcome = "incomplete"
		}
		r.assess(outcome, nil, "", "", "", false)
	}
	if contract != nil {
		contract.endpoint = h.endpoint
		contract.session = h.session
	}
	return r, nil
}

// CheckStdio starts the executable directly, with a minimal environment.
// Launching an executable runs its code even when no cases are provided.
func CheckStdio(ctx context.Context, command []string, o StdioOptions) (*Report, error) {
	if len(command) == 0 || strings.TrimSpace(command[0]) == "" {
		return nil, errUsage
	}
	for _, key := range o.Env {
		if !envName.MatchString(key) {
			return nil, errUsage
		}
	}
	cases, err := loadPlan(o.Cases, o.AllowTools)
	if err != nil {
		return nil, err
	}
	ctx, done, r, err := o.init(ctx, "stdio", 0)
	if err != nil {
		return nil, err
	}
	defer done()
	p, err := launch(ctx, command, o.Env, o.Timeout)
	if err == errUsage {
		return nil, err
	}
	if err != nil {
		r.Incomplete = true
		r.add("doctor.transport", "fail", "Could not start local server")
		return r, nil
	}
	defer p.close()
	inspectMCP(r, &rpc{wire: p}, o.ExpectTools, o.Legacy, cases)
	return r, nil
}

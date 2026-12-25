package gateway

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/internal/publicnet"
	"github.com/bdbrown4/agentgate/sdks/go/state"
)

// FederationSource is operator configuration. Headers runs separately for each HTTP exchange.
type FederationSource struct {
	Namespace, URL string
	AllowLoopback  bool
	TimeoutMS      *int
	Headers        func(context.Context) (http.Header, error) `json:"-"`
	Transport      http.RoundTripper                          `json:"-"`
}

// FederatedTool is the local access policy. Upstream hints and permissions are discarded.
type FederatedTool struct {
	Public, RequiresApproval bool
	Scopes                   []string
	Annotations              Object
}
type FederatedMCP struct {
	FederationSource
	ProtocolVersion string
	Tools           map[string]FederatedTool
}
type FederatedA2A struct {
	FederationSource
	Version, CardURL string
	Skills           []string
	Public           bool
	Scopes           []string
}

// FederationControls allows one fixed toggle or a live switch. A non-nil AllowedOrigins
// selects the DNS-pinned public HTTPS transport, including for an empty allowlist.
type FederationControls struct {
	AllowedOrigins []string
	Enabled        *bool
	Check          func(context.Context) (bool, error)
	OnEvent        func(Object)
}

type FederationOptions struct {
	MCP       []FederatedMCP
	A2A       []FederatedA2A
	Controls  FederationControls
	Inventory *FederationInventory
	Store     state.Store
}

type fedSource struct {
	timeout int
	FederationSource
	protocol, version, card string
	scopes, skills          []string
	public                  bool
	tools                   map[string]FederatedTool
	parameters              map[string][]mcpParam
	controls                FederationControls
	client                  *http.Client
	recorder                *FederationInventory
	record                  Object
}

var (
	invalidFederation = errors.New("invalid federation source, access policy or inventory")
	fedKey            = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$`)
	fedExact          = regexp.MustCompile(`(?i)^https://[^/?#@\\*\s]+/?$`)
)

func fedURL(raw string, local bool) (string, string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.Opaque != "" || u.User != nil || strings.ContainsAny(raw, "#\\ \t\n\r") || strings.ContainsAny(u.Host, "*%") ||
		u.Scheme != "https" && !(local && u.Scheme == "http" && slices.Contains([]string{"127.0.0.1", "::1", "localhost"}, strings.ToLower(u.Hostname()))) {
		return "", "", invalidFederation
	}
	if port := u.Port(); port != "" {
		if _, err = strconv.ParseUint(port, 10, 16); err != nil {
			return "", "", invalidFederation
		}
	}
	base := origin(u.Scheme + "://" + u.Host)
	if base == nil {
		return "", "", invalidFederation
	}
	u.Host = base.Host
	if u.Path == "" {
		u.Path = "/"
	}
	return base.ResolveReference(u).String(), base.String(), nil
}

func fedOrigins(c FederationControls) (map[string]bool, error) {
	if c.Enabled != nil && c.Check != nil {
		return nil, invalidFederation
	}
	var allowed map[string]bool
	if c.AllowedOrigins != nil {
		allowed = map[string]bool{}
		for _, raw := range c.AllowedOrigins {
			if !fedExact.MatchString(raw) {
				return nil, invalidFederation
			}
			_, key, err := fedURL(raw, false)
			if err != nil {
				return nil, err
			}
			u, _ := url.Parse(key)
			if ip, err := netip.ParseAddr(u.Hostname()); err == nil && !publicnet.Allowed(ip) {
				return nil, invalidFederation
			}
			allowed[key] = true
		}
	}
	return allowed, nil
}

func fedPrepare(o Options, f FederationOptions) ([]*fedSource, error) {
	c := f.Controls
	if c.Enabled != nil {
		v := *c.Enabled
		c.Enabled = &v
	}
	allowed, err := fedOrigins(c)
	if err != nil {
		return nil, err
	}
	identity := len(o.Keys) > 0 || o.OAuth != nil || o.Verify != nil || len(o.Authenticators) > 0
	access := func(public bool, scopes []string) bool {
		return public && scopes == nil || !public && len(scopes) > 0 && identity && validScopes(scopes)
	}
	seen := map[string]bool{}
	makeSource := func(src FederationSource, protocol string) (*fedSource, error) {
		if !fedKey.MatchString(src.Namespace) || strings.Contains(src.Namespace, "__") || seen[protocol+":"+src.Namespace] ||
			src.TimeoutMS != nil && (*src.TimeoutMS <= 0 || *src.TimeoutMS > 2147483647) || slices.Contains(o.Disabled, protocol) {
			return nil, invalidFederation
		}
		seen[protocol+":"+src.Namespace] = true
		target, host, err := fedURL(src.URL, src.AllowLoopback)
		if err != nil || allowed != nil && (!allowed[host] || src.AllowLoopback || src.Transport != nil) {
			return nil, invalidFederation
		}
		src.URL = target
		s := &fedSource{FederationSource: src, protocol: protocol, controls: c}
		if src.TimeoutMS != nil {
			s.timeout = *src.TimeoutMS
			s.TimeoutMS = nil
		}
		s.client = &http.Client{Transport: src.Transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		if allowed != nil {
			s.client = publicnet.Client(0)
		} else if src.Transport == nil {
			s.client.Transport = &http.Transport{DisableCompression: true, MaxResponseHeaderBytes: 65536, IdleConnTimeout: 30 * time.Second, MaxIdleConnsPerHost: 100}
		}
		return s, nil
	}
	var result []*fedSource
	for _, cfg := range f.MCP {
		s, err := makeSource(cfg.FederationSource, "mcp")
		if err != nil {
			return nil, err
		}
		s.version = cfg.ProtocolVersion
		if s.version == "" {
			s.version = "2025-11-25"
		}
		if s.version != Current && s.version != "2025-11-25" || len(cfg.Tools) == 0 {
			return nil, invalidFederation
		}
		s.tools = maps.Clone(cfg.Tools)
		for name, p := range s.tools {
			if !toolPattern.MatchString(name) || len(s.Namespace+"__"+name) > 128 || !access(p.Public, p.Scopes) || p.RequiresApproval && o.Approvals == nil {
				return nil, invalidFederation
			}
			for k, v := range p.Annotations {
				if k == "title" {
					if _, ok := v.(string); !ok {
						return nil, invalidFederation
					}
					continue
				}
				if _, ok := v.(bool); !ok || !fedHint(k) {
					return nil, invalidFederation
				}
			}
			p.Scopes = slices.Clone(p.Scopes)
			p.Annotations = clone(p.Annotations)
			s.tools[name] = p
		}
		result = append(result, s)
	}
	names := map[string]bool{}
	for _, skill := range o.A2A.Skills {
		names[str(skill["id"])] = true
	}
	for _, cfg := range f.A2A {
		s, err := makeSource(cfg.FederationSource, "a2a")
		if err != nil {
			return nil, err
		}
		s.version = cfg.Version
		if s.version == "" {
			s.version = "0.3"
		}
		if s.version != "0.3" && s.version != "1.0" || !access(cfg.Public, cfg.Scopes) || len(cfg.Skills) == 0 {
			return nil, invalidFederation
		}
		base, _ := url.Parse(s.URL)
		path := cfg.CardURL
		if path == "" {
			path = "/.well-known/agent-card.json"
		}
		ref, err := base.Parse(path)
		if err != nil || strings.ContainsAny(path, "#\\ \r\n\t") {
			return nil, invalidFederation
		}
		card, host, err := fedURL(ref.String(), s.AllowLoopback)
		if err != nil || host != base.Scheme+"://"+base.Host {
			return nil, invalidFederation
		}
		s.card = card
		s.scopes = slices.Clone(cfg.Scopes)
		s.public = cfg.Public
		s.skills = slices.Clone(cfg.Skills)
		for _, key := range cfg.Skills {
			name := s.Namespace + "__" + key
			if strings.TrimSpace(key) == "" || names[name] {
				return nil, invalidFederation
			}
			names[name] = true
		}
		result = append(result, s)
	}
	return result, nil
}

// PlanFederation validates configuration without consulting external services, switches or credentials.
func PlanFederation(o Options, f FederationOptions, review FederationReview) (Object, error) {
	sources, e := fedPrepare(o, f)
	if e != nil {
		return nil, e
	}
	inv, e := NewFederationInventory(review)
	if e != nil {
		return nil, e
	}
	if e = inv.begin(o, sources); e != nil {
		return nil, e
	}
	return inv.Plan()
}

// NewFederatedGateway discovers all selected contracts before returning a gateway. A
// disabled switch returns a local gateway. Any discovery error aborts the composition.
func NewFederatedGateway(ctx context.Context, o Options, f FederationOptions) (*Gateway, error) {
	sources, e := fedPrepare(o, f)
	if e != nil {
		return nil, e
	}
	final := "failed"
	if f.Inventory != nil {
		if e = f.Inventory.begin(o, sources); e != nil {
			return nil, e
		}
		defer func() { f.Inventory.finish(final) }()
	}
	if len(sources) == 0 || !fedStart(ctx, sources) {
		if e = ctx.Err(); e != nil {
			return nil, e
		}
		g, err := New(o)
		if err == nil {
			final = "disabled"
			if len(sources) == 0 {
				final = "ready"
			}
		}
		return g, err
	}
	type result struct {
		s      *fedSource
		tools  []Tool
		skills []Object
		err    error
	}
	ready := make(chan result, len(sources))
	for _, s := range sources {
		go func() {
			r := result{s: s}
			if s.protocol == "mcp" {
				r.tools, r.err = s.importTools(ctx)
			} else {
				r.skills, r.err = s.importSkills(ctx)
			}
			if r.err != nil {
				s.update(Object{"status": "failed"})
			}
			ready <- r
		}()
	}
	results := map[*fedSource]result{}
	for range sources {
		r := <-ready
		results[r.s] = r
		if r.err != nil {
			e = errors.New("federation discovery failed for " + r.s.Namespace)
		}
	}
	if e != nil {
		return nil, e
	}
	routes := map[string]*fedSource{}
	o.A2A.Skills = slices.Clone(o.A2A.Skills)
	for _, src := range sources {
		for _, skill := range results[src].skills {
			routes[str(skill["id"])] = src
			if src.public {
				o.A2A.Skills = append(o.A2A.Skills, skill)
			}
		}
	}
	if len(routes) > 0 {
		mountFederatedAgents(&o.A2A, routes, f.Store)
	}
	g, err := newGateway(o, len(routes) > 0)
	if err != nil {
		return nil, err
	}
	for _, s := range sources {
		for _, t := range results[s].tools {
			if err := g.addTool(t, "federation:"+s.Namespace); err != nil {
				return nil, err
			}
		}
	}
	final = "ready"
	return g, nil
}

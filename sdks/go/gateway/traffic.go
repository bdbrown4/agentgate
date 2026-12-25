package gateway

import (
	"bytes"
	"errors"
	"maps"
	"net/http"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
	"weak"
)

var documentPaths = map[string]string{
	"llms":                 "/llms.txt",
	"agents-md":            "/agents.md",
	"agents":               "/agents",
	"catalog":              "/.well-known/ai-catalog.json",
	"a2a-card":             "/.well-known/agent-card.json",
	"a2a-alias":            "/.well-known/agent.json",
	"mcp-tool-card":        "/.well-known/mcp-server-card.json",
	"mcp-connection-card":  "/mcp/server-card",
	"mcp-connection-alias": "/.well-known/mcp/server-card.json",
	"webmcp-script":        "/webmcp.js",
}

// DocumentPaths returns a fresh map of the unprefixed discovery routes.
// Modifying the result never changes routing or counter labels.
func DocumentPaths() map[string]string { return maps.Clone(documentPaths) }

// AgentCount contains only fixed dimensions and a UTC-hour bucket in milliseconds.
type AgentCount struct {
	Hour    int64  `json:"hour"`
	Surface string `json:"surface"`
	Method  string `json:"method"`
	Outcome string `json:"outcome"`
	Count   int64  `json:"count"`
}
type CountOptions struct {
	Original *http.Request
	Markdown bool
}
type CounterOptions struct {
	BasePath   string
	DomainRoot bool
	// Omit Hours for 24. A specified value must be 1 through 24.
	Hours   *int
	OnCount func(AgentCount)
}
type AgentCounter struct {
	opts    CounterOptions
	hours   int
	paths   map[string]string
	mu      sync.Mutex
	seen    map[weak.Pointer[http.Request]]bool
	buckets []AgentCount
}

func NewAgentCounter(opts CounterOptions) (*AgentCounter, error) {
	hours := 24
	if opts.Hours != nil {
		hours = *opts.Hours
	}
	if hours < 1 || hours > 24 {
		return nil, errors.New("hours must be 1 through 24")
	}
	prefix := strings.Trim(opts.BasePath, "/")
	if prefix != "" {
		prefix = "/" + prefix
	}
	paths := map[string]string{
		"/.well-known/ucp":     "ucp-profile",
		"/ucp/mcp":             "ucp-mcp",
		"/ucp/catalog/search":  "ucp-search",
		"/ucp/catalog/lookup":  "ucp-lookup",
		"/ucp/catalog/product": "ucp-product",
	}
	for k, p := range documentPaths {
		paths[prefix+p] = k
	}
	paths[prefix+"/mcp"] = "mcp"
	paths[prefix+"/a2a"] = "a2a"
	if opts.DomainRoot {
		paths["/"] = "homepage"
		if prefix != "" {
			for _, k := range []string{"catalog", "mcp-connection-alias", "mcp-tool-card"} {
				paths[documentPaths[k]] = "root-" + k
			}
		}
	}
	return &AgentCounter{opts: opts, hours: hours, paths: paths, seen: map[weak.Pointer[http.Request]]bool{}}, nil
}
func (c *AgentCounter) prune() int64 {
	now := time.Now().UTC().Truncate(time.Hour).UnixMilli()
	c.buckets = slices.DeleteFunc(c.buckets, func(v AgentCount) bool { return v.Hour > now || v.Hour <= now-int64(c.hours)*3600000 })
	return now
}

type counted struct {
	counter weak.Pointer[AgentCounter]
	key     weak.Pointer[http.Request]
}

func forget(row counted) {
	if c := row.counter.Value(); c != nil {
		c.mu.Lock()
		delete(c.seen, row.key)
		c.mu.Unlock()
	}
}
func (c *AgentCounter) mark(r *http.Request) {
	key := weak.Make(r)
	c.seen[key] = true
	runtime.AddCleanup(r, forget, counted{weak.Make(c), key})
}

// Record a request once. No identifying values are retained with the totals.
// The optional sink is called outside the lock with a copy of the one-request delta.
func (c *AgentCounter) Record(r *http.Request, status int, opts CountOptions) {
	incoming := r
	if c.opts.DomainRoot && opts.Original != nil {
		incoming = opts.Original
	}
	method := incoming.Method
	if method != "GET" && method != "HEAD" && method != "POST" {
		return
	}
	surface := c.paths[incoming.URL.EscapedPath()]
	if surface == "" && r != incoming {
		surface = c.paths[r.URL.EscapedPath()]
	}
	if opts.Markdown {
		surface = "markdown"
	}
	if surface == "" || method == "POST" && surface != "mcp" && surface != "a2a" && (!strings.HasPrefix(surface, "ucp-") || surface == "ucp-profile") {
		return
	}
	c.mu.Lock()
	if c.seen[weak.Make(r)] || opts.Original != nil && c.seen[weak.Make(opts.Original)] {
		c.mu.Unlock()
		return
	}
	c.mark(r)
	if opts.Original != nil && opts.Original != r {
		c.mark(opts.Original)
	}
	outcome := "served"
	if status < 200 || status >= 400 {
		outcome = "error"
	}
	delta := AgentCount{c.prune(), surface, method, outcome, 1}
	idx := slices.IndexFunc(c.buckets, func(a AgentCount) bool {
		return a.Hour == delta.Hour && a.Surface == surface && a.Method == method && a.Outcome == outcome
	})
	if idx >= 0 {
		c.buckets[idx].Count++
	} else {
		c.buckets = append(c.buckets, delta)
	}
	c.mu.Unlock()
	if sink := c.opts.OnCount; sink != nil {
		defer func() { _ = recover() }()
		sink(delta)
	}
}
func (c *AgentCounter) Snapshot() []AgentCount {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.prune()
	return append([]AgentCount{}, c.buckets...)
}

// IsDocument includes caller-sensitive tool cards. PublicDocumentHandler excludes those cards.
func (g *Gateway) IsDocument(path string) bool {
	if g.builtinDocument(path) {
		return true
	}
	if !strings.HasPrefix(path, g.opts.BasePath+"/") {
		return false
	}
	path = fixedPath(strings.TrimPrefix(path, g.opts.BasePath))
	get, _ := g.matchRoute("GET", path)
	head, _ := g.matchRoute("HEAD", path)
	return get.document && head.document
}

func (g *Gateway) builtinDocument(path string) bool {
	if !strings.HasPrefix(path, g.opts.BasePath+"/") {
		return false
	}
	switch strings.TrimRight(strings.TrimPrefix(path, g.opts.BasePath), "/") {
	case "/agents":
		return g.opts.Guides.Agents
	case "/agents.md":
		return g.opts.Guides.AgentsMarkdown
	case "/llms.txt":
		return g.enabled("llmsTxt")
	case CatalogPath:
		return g.enabled("aiCatalog")
	case AgentCardPath, LegacyAgentPath:
		return g.enabled("a2a")
	case ServerCardPath, ServerCardAlias, ToolCardPath:
		return g.enabled("aiCatalog") && g.enabled("mcp")
	case "/webmcp.js":
		return g.enabled("mcp")
	}
	return false
}

type PublicDocumentOptions struct {
	Documents, Origins []string
	Signals            map[string]string
	// Optional anonymous GET renderer, including when the outer method was HEAD.
	Render http.Handler
}
type publicResponse struct {
	bytes.Buffer
	headers http.Header
	status  int
}

func (p *publicResponse) Header() http.Header { return p.headers }
func (p *publicResponse) WriteHeader(status int) {
	if p.status == 0 {
		p.status = status
	}
}
func (p *publicResponse) Write(b []byte) (int, error) { p.WriteHeader(200); return p.Buffer.Write(b) }

// PublicDocumentHandler returns a function that writes only selected, enabled anonymous
// documents. A false result tells the host to continue through its usual access policy.
func (g *Gateway) PublicDocumentHandler(opts PublicDocumentOptions) (func(http.ResponseWriter, *http.Request) bool, error) {
	paths := map[string]string{}
	for _, key := range opts.Documents {
		path, ok := documentPaths[key]
		if !ok || key == "mcp-tool-card" {
			return nil, errors.New("expected an anonymous public document")
		}
		if g.IsDocument(g.Path(path)) {
			paths[g.Path(path)] = key
		}
	}
	origins := slices.Clone(opts.Origins)
	anyOrigin := slices.Contains(origins, "*")
	signal, err := ContentSignal(opts.Signals)
	if err != nil {
		return nil, err
	}
	const methods = "GET, HEAD, OPTIONS"
	return func(w http.ResponseWriter, r *http.Request) bool {
		path := r.URL.EscapedPath()
		key := paths[path]
		if key == "" || r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS" {
			return false
		}
		deny := func() bool {
			w.Header().Del("Access-Control-Allow-Origin")
			w.Header().Del("Access-Control-Allow-Credentials")
			w.Header().Del("Access-Control-Allow-Private-Network")
			w.Header().Set("Cache-Control", "no-store")
			vary(w.Header(), "Origin")
			w.WriteHeader(403)
			return true
		}
		origin := r.Header.Get("Origin")
		if len(r.Header.Values("Origin")) > 1 || origin != "" && !anyOrigin && !slices.Contains(origins, origin) {
			return deny()
		}
		allowed := []string{"accept"}
		if key == "a2a-card" {
			allowed = append(allowed, "a2a-version")
		}
		p := &publicResponse{headers: make(http.Header)}
		h := p.headers
		if r.Method == "OPTIONS" {
			m := strings.Join(r.Header.Values("Access-Control-Request-Method"), ",")
			if m != "" && m != "GET" && m != "HEAD" {
				return deny()
			}
			for _, f := range strings.Split(strings.Join(r.Header.Values("Access-Control-Request-Headers"), ","), ",") {
				if k := strings.ToLower(strings.TrimSpace(f)); k != "" && !slices.Contains(allowed, k) {
					return deny()
				}
			}
			h.Set("Allow", methods)
			h.Set("Access-Control-Allow-Methods", methods)
			h.Set("Access-Control-Allow-Headers", strings.Join(allowed, ", "))
			h.Set("Cache-Control", "no-store")
			h.Set("Vary", "Access-Control-Request-Method, Access-Control-Request-Headers")
			p.status = 204
		} else {
			clean, err := http.NewRequestWithContext(r.Context(), "GET", g.url.Scheme+"://"+g.url.Host+path, nil)
			if err != nil {
				return deny()
			}
			for _, k := range allowed {
				for _, v := range r.Header.Values(k) {
					clean.Header.Add(k, v)
				}
			}
			if opts.Render == nil {
				clean.RemoteAddr = r.RemoteAddr
				if limiter, ok := g.opts.RateLimit.(*RateLimiter); ok {
					// Forward only the normalized address. The renderer must not see
					// the caller's forwarding chain or authorization headers.
					clean.RemoteAddr = limiter.clientAddress(r)
				}
				g.ServeHTTP(p, clean)
			} else {
				opts.Render.ServeHTTP(p, clean)
			}
			// Canonicalize all field names before checking even a renderer that wrote map keys directly.
			h = make(http.Header)
			for k, values := range p.headers {
				for _, v := range values {
					h.Add(k, v)
				}
			}
			for _, k := range []string{"Set-Cookie", "Www-Authenticate", "Access-Control-Allow-Credentials"} {
				if h.Values(k) != nil {
					return deny()
				}
			}
			for _, field := range strings.Split(strings.Join(h.Values("Vary"), ","), ",") {
				switch strings.ToLower(strings.TrimSpace(field)) {
				case "authorization", "cookie", "x-api-key":
					return deny()
				}
			}
			if key == "a2a-card" {
				h.Set("Vary", MergeVary(strings.Join(h.Values("Vary"), ","), "Accept", "A2A-Version"))
			}
		}
		if signal != "" && h.Values("Content-Signal") == nil {
			h.Set("Content-Signal", signal)
		}
		h.Del("Access-Control-Allow-Private-Network")
		h.Del("Access-Control-Allow-Origin")
		for _, k := range []string{"Access-Control-Allow-Origin", "Access-Control-Allow-Credentials", "Access-Control-Allow-Private-Network"} {
			w.Header().Del(k)
		}
		if anyOrigin {
			h.Set("Access-Control-Allow-Origin", "*")
		} else {
			if origin != "" {
				h.Set("Access-Control-Allow-Origin", origin)
			}
			h.Set("Vary", MergeVary(strings.Join(h.Values("Vary"), ","), "Origin"))
		}
		h.Set("Access-Control-Expose-Headers", MergeVary(strings.Join(h.Values("Access-Control-Expose-Headers"), ","), "Content-Signal, Link, X-Markdown-Tokens"))
		if prior := w.Header().Values("Vary"); len(prior) > 0 {
			vary(h, strings.Join(prior, ","))
		}
		for k, v := range h {
			w.Header()[k] = v
		}
		if p.status == 0 {
			p.status = 200
		}
		w.WriteHeader(p.status)
		if r.Method == "GET" {
			_, _ = w.Write(p.Bytes())
		}
		return true
	}, nil
}

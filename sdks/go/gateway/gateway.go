// Package gateway implements an in-process net/http gateway. Configure HTTP
// routes before serving. Named plugins can change registry entries at runtime.
package gateway

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

type Object = map[string]any

const Current = "2026-07-28"

func Versions() []string {
	return []string{Current, "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"}
}

type Principal struct {
	ID, Name  string
	Scopes    []string
	Anonymous bool
	Tenant    string
}

func (p Principal) Has(scopes ...string) bool {
	if slices.Contains(p.Scopes, "*") {
		return true
	}
	for _, s := range scopes {
		if !slices.Contains(p.Scopes, s) {
			return false
		}
	}
	return true
}

func anonymous(sid string) Principal {
	id := "anon:req:" + randomID()
	if sid != "" {
		sum := sha256.Sum256([]byte(sid))
		id = "anon:sess:" + hex.EncodeToString(sum[:8])
	}
	return Principal{ID: id, Name: "anonymous", Anonymous: true}
}

type APIKey struct {
	Key, Name string
	Scopes    []string
}
type Authenticator func(*http.Request) (*Principal, error)
type Verify func(context.Context, string, *http.Request) (*Principal, error)
type Handler func(*Call, Object) (Object, error)
type Route func(http.ResponseWriter, *http.Request, Principal)
type Plugin func(*Gateway) error
type Validator func(Object, any, bool) error

// InputParser replaces the tool's input validation. It receives business arguments,
// without the generated responseMode, and returns the values for approval and execution.
type InputParser func(context.Context, Object) (Object, error)

// InputIssue is safe to show to a caller. Other parser failures are internal errors.
type InputIssue string

func (e InputIssue) Error() string { return string(e) }

type SessionAuth interface {
	VerifyToken(context.Context, string) (*Principal, error)
	Mount(*Gateway) error
}
type ApprovalService interface {
	Authorize(*Call, Object, Object, Object, bool) (Object, error)
	Mount(*Gateway) error
}
type Quota interface {
	Check(*http.Request, *Principal, bool) (http.Header, bool)
}

type Call struct {
	context.Context
	Gateway             *Gateway
	Request             *http.Request
	Principal           Principal
	ID                  any
	Tool                string
	Meta, Capabilities  Object
	Progress            func(float64, float64, string)
	AcceptedOutputModes []string
}

type Options struct {
	Name, URL, Description, BasePath                 string
	ServerName, Version, Instructions, ServerCardURL string
	ProtocolVersions                                 []string
	Keys                                             []APIKey
	Verify                                           Verify
	Authenticators                                   []Authenticator
	OAuth                                            SessionAuth
	Audience, AuthorizationServers                   []string
	Required, AllowImplicitPolicy, ExposeErrors      bool
	Origins, AllowedHosts                            []string
	AllowPrivateNetwork                              bool
	MaxBodyBytes                                     int64
	Disabled                                         []string
	Guides                                           Guides
	WebMCP                                           WebMCP
	CatalogEntries                                   []Object
	CatalogVersion                                   string
	A2A                                              AgentOptions
	RateLimit                                        Quota
	Approvals                                        ApprovalService
	Validate                                         Validator
	Before                                           Handler
	After                                            func(*Call, Object, Object) (Object, error)
	OnEvent                                          func(Object)
}
type Guides struct {
	Agents, AgentsMarkdown, LLMSTxt, Tokens bool
	Facts                                   []Fact
	// CountTokens receives the final Markdown for GET and HEAD. It takes precedence over Tokens.
	CountTokens func(string) int `json:"-"`
}
type Fact struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}
type WebMCP struct{ Credentials, Result string }
type Tool struct {
	Name, Title, Description               string
	Public                                 bool
	Scopes                                 []string
	InputSchema, OutputSchema, Annotations Object
	RequiresApproval                       bool
	TimeoutMS                              int
	Handle                                 Handler
	ParseInput                             InputParser
}
type Resource struct {
	URI, Name, Title, Description, MIMEType string
	Scopes                                  []string
	Read                                    Handler
}
type Prompt struct {
	Name, Title, Description string
	Scopes                   []string
	Arguments                []Object
	Get                      Handler
}

type entry struct {
	key      string
	info     Object
	scopes   []string
	handle   Handler
	project  projection
	timeout  int
	parse    InputParser
	original Object
}
type keyRecord struct {
	digest    [32]byte
	principal Principal
}
type route struct {
	protected, document bool
	handle              Route
}
type Gateway struct {
	opts           Options
	url            *url.URL
	info           Object
	versions       []string
	origins, hosts map[string]bool
	keys           []keyRecord
	identity       bool
	mu             sync.Mutex
	started        bool
	entries        map[string]*Registry[*entry]
	skills         *Registry[*entry]
	routes         map[string]route
	routeOrder     []string
	MCP            *MCPServer
	Agent          *AgentServer
}

func randomID() string {
	var b [16]byte
	_, err := rand.Read(b[:])
	if err != nil {
		panic(err)
	}
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}
func obj(v any) Object       { o, _ := v.(Object); return o }
func str(v any) string       { x, _ := v.(string); return x }
func list(v any) []any       { a, _ := v.([]any); return a }
func jsonBytes(v any) []byte { b, _ := json.Marshal(v); return b }
func clone(o Object) Object  { var v Object; _ = json.Unmarshal(jsonBytes(o), &v); return v }
func asStrings(v any) []string {
	r := []string{}
	for _, x := range list(v) {
		r = append(r, str(x))
	}
	return r
}
func put(o Object, k, v string) {
	if v != "" {
		o[k] = v
	}
}
func jsonResponse(w http.ResponseWriter, status int, data any) {
	b, err := json.Marshal(data)
	if err != nil {
		b = []byte(`{"error":"internal_error"}`)
		status = 500
	}
	if w.Header().Get("Content-Type") == "" {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
	}
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

func origin(raw string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" || u.RawQuery != "" || u.ForceQuery || (u.Path != "" && u.Path != "/") || (u.Scheme != "http" && u.Scheme != "https") || strings.ContainsAny(raw, "\\% \r\n\t") {
		return nil
	}
	name := strings.ToLower(u.Hostname())
	if strings.Contains(name, ":") {
		name = "[" + name + "]"
	}
	port := u.Port()
	if port != "" && !(port == "443" && u.Scheme == "https" || port == "80" && u.Scheme == "http") {
		name += ":" + port
	}
	return &url.URL{Scheme: u.Scheme, Host: name}
}

var basePattern = regexp.MustCompile(`^(/[A-Za-z0-9_.~-]+)*/?$`)
var toolPattern = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,128}$`)

func validScopes(scopes []string) bool {
	seen := map[string]bool{}
	for _, s := range scopes {
		if strings.TrimSpace(s) == "" || seen[s] {
			return false
		}
		seen[s] = true
	}
	return true
}

// New resolves the operator's configuration and rejects impossible policies.
func New(o Options) (*Gateway, error) {
	root := origin(o.URL)
	if root == nil || strings.TrimSpace(o.Name) == "" || !basePattern.MatchString(o.BasePath) || strings.Contains(o.BasePath+"/", "/../") || strings.Contains(o.BasePath+"/", "/./") {
		return nil, errors.New("invalid site or base path")
	}
	if !slices.Contains([]string{"", "omit", "same-origin"}, o.WebMCP.Credentials) || !slices.Contains([]string{"", "raw", "structured"}, o.WebMCP.Result) {
		return nil, errors.New("invalid WebMCP transport")
	}
	o.URL = root.String()
	o.BasePath = strings.TrimSuffix(o.BasePath, "/")
	if o.Version == "" {
		o.Version = "0.1.0"
	}
	if o.CatalogVersion == "" {
		o.CatalogVersion = "0.9"
	}
	o.Instructions = strings.TrimSpace(o.Instructions)
	if o.Instructions == "" {
		o.Instructions = "Agent endpoint for " + o.Name + "."
	}
	if o.MaxBodyBytes < 0 {
		return nil, errors.New("MaxBodyBytes must be positive or zero for the default")
	}
	if o.MaxBodyBytes == 0 {
		o.MaxBodyBytes = 1 << 20
	}
	if o.Validate == nil {
		o.Validate = Validate
	}
	o.Disabled = slices.Clone(o.Disabled)
	o.AllowedHosts = slices.Clone(o.AllowedHosts)
	o.Origins = slices.Clone(o.Origins)
	o.Authenticators = slices.Clone(o.Authenticators)
	o.Audience = slices.Clone(o.Audience)
	o.AuthorizationServers = slices.Clone(o.AuthorizationServers)
	o.A2A.Scopes = slices.Clone(o.A2A.Scopes)
	g := &Gateway{url: root, info: Object{"name": cmp.Or(o.ServerName, "agentgate"), "version": o.Version},
		versions: append(slices.Clone(o.ProtocolVersions), Versions()...), origins: map[string]bool{}, hosts: map[string]bool{root.Host: true},
		skills: newEntries(), entries: map[string]*Registry[*entry]{"tools": newEntries(), "resources": newEntries(), "prompts": newEntries()}, routes: map[string]route{}}
	for _, s := range o.Origins {
		if s == "*" {
			g.origins["*"] = true
			continue
		}
		u := origin(s)
		if u == nil || u.String() != s {
			return nil, errors.New("invalid allowed origin")
		}
		g.origins[u.String()] = true
	}
	for _, s := range o.AllowedHosts {
		u := origin(root.Scheme + "://" + s)
		if u == nil || strings.ContainsAny(s, "/?#") {
			return nil, errors.New("invalid allowed host")
		}
		g.hosts[u.Host] = true
	}
	for _, k := range o.Keys {
		if strings.TrimSpace(k.Key) == "" || !validScopes(k.Scopes) {
			return nil, errors.New("invalid API key policy")
		}
		d := sha256.Sum256([]byte(k.Key))
		short := hex.EncodeToString(d[:4])
		for _, old := range g.keys {
			if old.principal.ID == "key:"+short {
				return nil, errors.New("duplicate key id")
			}
		}
		if k.Name == "" {
			k.Name = "key-" + short
		}
		if k.Scopes == nil {
			k.Scopes = []string{"*"}
		}
		g.keys = append(g.keys, keyRecord{d, Principal{ID: "key:" + short, Name: k.Name, Scopes: slices.Clone(k.Scopes)}})
	}
	o.Keys = nil
	g.opts = o
	g.identity = len(g.keys) > 0 || o.Verify != nil || len(o.Authenticators) > 0 || o.OAuth != nil
	if !validScopes(o.A2A.Scopes) || (o.Required || len(o.A2A.Scopes) > 0) && !g.identity {
		return nil, errors.New("invalid scopes or no identity source")
	}
	g.MCP = newMCP(g)
	g.Agent = newAgent(g)
	for _, skill := range o.A2A.Skills {
		if err := (PluginAPI{Gateway: g, Name: "config"}).Skill(skill); err != nil {
			return nil, err
		}
	}
	if o.OAuth != nil {
		if err := o.OAuth.Mount(g); err != nil {
			return nil, err
		}
	} else if len(o.AuthorizationServers) > 0 {
		if err := g.Route("GET", resourceMetadataPath, false, func(w http.ResponseWriter, _ *http.Request, _ Principal) {
			resource := o.URL
			if len(o.Audience) > 0 {
				resource = o.Audience[0]
			}
			jsonResponse(w, 200, Object{"resource": resource, "authorization_servers": o.AuthorizationServers, "bearer_methods_supported": []string{"header"}})
		}); err != nil {
			return nil, err
		}
	}
	if o.Approvals != nil {
		if err := o.Approvals.Mount(g); err != nil {
			return nil, err
		}
	}
	return g, nil
}

func (g *Gateway) Path(path string) string {
	return g.opts.BasePath + "/" + strings.TrimLeft(path, "/")
}
func (g *Gateway) Absolute(path string) string { return g.opts.URL + g.Path(path) }
func (g *Gateway) enabled(surface string) bool { return !slices.Contains(g.opts.Disabled, surface) }
func (g *Gateway) Use(plugin Plugin) error     { return plugin(g) }
func (g *Gateway) Route(method, path string, protected bool, handle Route) error {
	return g.mount([]string{strings.ToUpper(method)}, path, protected, false, handle)
}

// Document registers one renderer and the same policy for GET and HEAD.
func (g *Gateway) Document(path string, protected bool, handle Route) error {
	return g.mount([]string{"GET", "HEAD"}, path, protected, true, handle)
}
func fixedPath(path string) string {
	path = strings.TrimRight(path, "/")
	if path == "" {
		return "/"
	}
	return path
}
func (g *Gateway) mount(methods []string, path string, protected, document bool, handle Route) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.started || handle == nil || !strings.HasPrefix(path, "/") || reserved[fixedPath(path)] {
		return errors.New("late, invalid or reserved route")
	}
	path = fixedPath(path)
	for _, method := range methods {
		if _, ok := g.routes[method+" "+path]; ok {
			return errors.New("duplicate route")
		}
	}
	for _, method := range methods {
		key := method + " " + path
		g.routes[key] = route{protected, document, handle}
		g.routeOrder = append(g.routeOrder, key)
	}
	return nil
}
func (g *Gateway) matchRoute(verb, path string) (route, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, key := range g.routeOrder {
		method, pattern, _ := strings.Cut(key, " ")
		if (method == verb || method == "ANY") && (pattern == path || strings.HasSuffix(pattern, "/*") && strings.HasPrefix(path, strings.TrimSuffix(pattern, "*"))) {
			return g.routes[key], true
		}
	}
	return route{}, false
}

// MatchesPath includes the configured base path and ignores query strings.
func (g *Gateway) MatchesPath(pathname string) bool {
	url, err := url.Parse(pathname)
	if err != nil {
		return false
	}
	raw := fixedPath(url.Path)
	if g.opts.BasePath != "" && ((g.opts.OAuth != nil || len(g.opts.AuthorizationServers) > 0) && raw == resourceMetadataPath+g.opts.BasePath ||
		g.opts.OAuth != nil && raw == authorizationMetadataPath+g.opts.BasePath) {
		return true
	}
	if !strings.HasPrefix(raw, g.opts.BasePath+"/") {
		return false
	}
	path := strings.TrimPrefix(raw, g.opts.BasePath)
	if g.builtinDocument(raw) || path == "/health" || path == "/a2a" && g.enabled("a2a") || path == "/mcp" && g.enabled("mcp") {
		return true
	}
	for _, v := range []string{"GET", "POST", "DELETE", "ANY"} {
		if _, ok := g.matchRoute(v, path); ok {
			return true
		}
	}
	return false
}

// Unwrap preserves streaming through http.ResponseController.
type statusWriter struct {
	http.ResponseWriter
	status int
	head   bool
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *statusWriter) WriteHeader(status int) {
	if w.status == 0 && status >= 200 {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}
func (w *statusWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	if w.head {
		return len(p), nil
	}
	return w.ResponseWriter.Write(p)
}
func (w *statusWriter) FlushError() error {
	if w.status == 0 {
		w.status = 200
	}
	return http.NewResponseController(w.ResponseWriter).Flush()
}

func (g *Gateway) register(owner, kind, key string, info Object, scopes []string, handle Handler, plan projection, timeout int, parser InputParser, original Object) error {
	if handle == nil || key == "" {
		return errors.New("invalid entry")
	}
	if !validScopes(scopes) || !g.identity && len(scopes) > 0 {
		return errors.New("invalid scopes or no identity source")
	}
	copy := clone(info)
	if copy == nil {
		return errors.New("not a JSON descriptor")
	}
	return g.entries[kind].Register(&entry{key: key, info: copy, scopes: slices.Clone(scopes), handle: handle, project: plan, timeout: timeout, parse: parser, original: clone(original)}, owner)
}
func (g *Gateway) Tool(t Tool) error { return g.addTool(t, "gateway") }
func (g *Gateway) addTool(t Tool, owner string) error {
	if !toolPattern.MatchString(t.Name) || t.Public && len(t.Scopes) > 0 || !t.Public && len(t.Scopes) == 0 && !g.opts.AllowImplicitPolicy || t.TimeoutMS < 0 || t.RequiresApproval && g.opts.Approvals == nil {
		return errors.New("tool requires an explicit valid policy")
	}
	if t.InputSchema == nil {
		t.InputSchema = Object{"type": "object"}
	}
	info := Object{"name": t.Name, "description": t.Description, "inputSchema": t.InputSchema}
	put(info, "title", t.Title)
	if t.Public {
		info["public"] = true
	}
	if len(t.Scopes) > 0 {
		info["scopes"] = t.Scopes
	}
	if t.Annotations != nil {
		info["annotations"] = t.Annotations
	}
	if t.OutputSchema != nil {
		if t.OutputSchema["type"] != "object" {
			return errors.New("tool output schema must be an object")
		}
		info["outputSchema"] = t.OutputSchema
	}
	if t.RequiresApproval {
		info["requiresApproval"] = true
	}
	if t.TimeoutMS > 0 {
		info["timeoutMs"] = t.TimeoutMS
	} else {
		t.TimeoutMS = 30000
	}
	info = clone(info)
	if info == nil {
		return errors.New("invalid tool schema")
	}
	plan, err := compact(info)
	if err != nil {
		return err
	}
	return g.register(owner, "tools", t.Name, info, t.Scopes, t.Handle, plan, t.TimeoutMS, t.ParseInput, t.InputSchema)
}
func (g *Gateway) Resource(r Resource) error { return g.addResource(r, "gateway") }
func (g *Gateway) addResource(r Resource, owner string) error {
	v := Object{"uri": r.URI, "name": r.Name}
	put(v, "description", r.Description)
	put(v, "title", r.Title)
	put(v, "mimeType", r.MIMEType)
	return g.register(owner, "resources", r.URI, v, r.Scopes, r.Read, nil, 0, nil, nil)
}
func (g *Gateway) Prompt(p Prompt) error { return g.addPrompt(p, "gateway") }
func (g *Gateway) addPrompt(p Prompt, owner string) error {
	v := Object{"name": p.Name}
	put(v, "description", p.Description)
	put(v, "title", p.Title)
	if p.Arguments != nil {
		v["arguments"] = p.Arguments
	}
	return g.register(owner, "prompts", p.Name, v, p.Scopes, p.Get, nil, 0, nil, nil)
}

// ToolCallDecision is a private application view of the registered scope rule.
// An allowed tool may still need human approval and row-level authorization.
type ToolCallDecision struct {
	Allowed        bool     `json:"allowed"`
	Reason         string   `json:"reason,omitempty"`
	RequiredScopes []string `json:"requiredScopes,omitempty"`
}

// DecideToolCall returns false in the second position if the tool is not registered.
func (g *Gateway) DecideToolCall(p Principal, name string) (ToolCallDecision, bool) {
	entry, found := g.entries["tools"].Get(name)
	if !found {
		return ToolCallDecision{}, false
	}
	if p.Has(entry.scopes...) {
		return ToolCallDecision{Allowed: true}, true
	}
	return ToolCallDecision{Reason: "missing_scopes", RequiredScopes: slices.Clone(entry.scopes)}, true
}

// CanRead applies the registered resource or prompt scopes. Unknown entries are hidden.
func (g *Gateway) CanRead(p Principal, kind, key string) bool {
	if kind != "resources" && kind != "prompts" {
		return false
	}
	entry, ok := g.entries[kind].Get(key)
	return ok && p.Has(entry.scopes...)
}

func (g *Gateway) Visible(kind string, caller Principal) []Object {
	visible := []Object{}
	if g.entries[kind] == nil {
		return visible
	}
	for _, e := range g.entries[kind].List() {
		if caller.Has(e.scopes...) {
			visible = append(visible, clone(e.info))
		}
	}
	return visible
}
func (g *Gateway) capabilities() Object {
	caps := Object{}
	for kind, items := range g.entries {
		if items.Size() > 0 {
			v := Object{"listChanged": false}
			if kind == "resources" {
				v["subscribe"] = false
			}
			caps[kind] = v
		}
	}
	return caps
}
func (g *Gateway) instructions() string {
	text := g.opts.Instructions
	for _, e := range g.entries["tools"].List() {
		key := e.key
		if e.project != nil && len(e.scopes) == 0 {
			text += "\nFor " + key + `, use responseMode: "compact" for a smaller result or omit it for full details.`
		}
	}
	return text
}

// Emit reports a host-initiated event through the configured gateway audit hook.
func (g *Gateway) Emit(event Object) { g.emit(clone(event)) }

func (g *Gateway) emit(event Object) {
	defer func() {
		if recover() != nil {
			log.Print("agentgate: audit hook failed")
		}
	}()
	if g.opts.OnEvent != nil {
		event["ts"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
		g.opts.OnEvent(event)
	}
}
func credential(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && (auth[6] == ' ' || auth[6] == '\t') && strings.EqualFold(auth[:6], "bearer") {
		return strings.TrimSpace(auth[7:])
	}
	return strings.TrimSpace(r.Header.Get("X-Api-Key"))
}

// RequireAuth applies this gateway's identity settings to a host-owned route.
// On failure it sends the 401 challenge and returns nil. The host owns route quotas.
func (g *Gateway) RequireAuth(w http.ResponseWriter, r *http.Request) *Principal {
	p := g.identify(r)
	if p == nil {
		g.unauthorized(w)
	}
	return p
}
func (g *Gateway) unauthorized(w http.ResponseWriter) {
	challenge := `Bearer realm="agentgate"`
	if g.opts.OAuth != nil || len(g.opts.AuthorizationServers) > 0 {
		challenge += `, resource_metadata="` + g.Absolute("/.well-known/oauth-protected-resource") + `"`
	}
	w.Header().Set("WWW-Authenticate", challenge)
	jsonResponse(w, 401, Object{"error": "unauthorized", "message": "Send a bearer token in Authorization or an API key in X-Api-Key."})
}
func (g *Gateway) identify(r *http.Request) *Principal {
	token := credential(r)
	if token == "" {
		if g.opts.Required {
			return nil
		}
		p := anonymous(r.Header.Get("Mcp-Session-Id"))
		return &p
	}
	d := sha256.Sum256([]byte(token))
	for _, k := range g.keys {
		if subtle.ConstantTimeCompare(k.digest[:], d[:]) == 1 {
			p := k.principal
			p.Scopes = slices.Clone(p.Scopes)
			return &p
		}
	}
	if g.opts.OAuth != nil {
		p, err := g.opts.OAuth.VerifyToken(r.Context(), token)
		if err != nil {
			return nil
		}
		if p != nil {
			return p
		}
	}
	if g.opts.Verify != nil {
		p, err := g.opts.Verify(r.Context(), token, r)
		if err != nil {
			return nil
		}
		if p != nil {
			return p
		}
	}
	for _, identify := range g.opts.Authenticators {
		p, err := identify(r)
		if err != nil {
			return nil
		}
		if p != nil {
			return p
		}
	}
	return nil
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	g.started = true
	g.mu.Unlock()
	tracked := &statusWriter{ResponseWriter: w, head: r.Method == "HEAD"}
	w = tracked
	start := time.Now()
	defer func() {
		if recover() != nil {
			log.Print("agentgate: handler failed")
			if tracked.status == 0 {
				jsonResponse(w, 500, Object{"error": "internal_error"})
			}
		}
		if tracked.status == 0 {
			tracked.status = 200
		}
		if r.Method != "OPTIONS" || tracked.status != 204 {
			g.emit(Object{"type": "request", "method": r.Method, "path": fixedPath(r.URL.Path), "status": tracked.status, "durationMs": time.Since(start).Milliseconds()})
		}
	}()
	unknown := func() { jsonResponse(w, 404, Object{"error": "not_found"}) }
	routePath := fixedPath(r.URL.Path)
	if g.opts.BasePath != "" && (g.opts.OAuth != nil || len(g.opts.AuthorizationServers) > 0) {
		for _, doc := range []string{resourceMetadataPath, authorizationMetadataPath} {
			if routePath == doc+g.opts.BasePath {
				routePath = g.Path(doc)
				break
			}
		}
	}
	if !strings.HasPrefix(routePath, g.opts.BasePath+"/") {
		unknown()
		return
	}
	path := strings.TrimPrefix(routePath, g.opts.BasePath)
	verb := r.Method
	h := w.Header()
	for _, k := range []string{"Authorization", "Origin", "X-API-Key", "Mcp-Session-Id"} {
		if len(r.Header.Values(k)) > 1 {
			w.WriteHeader(400)
			return
		}
	}
	raw := r.Header.Get("Origin")
	allowed := len(r.Header.Values("Origin")) == 0 || raw == g.opts.URL || raw != "*" && g.origins[raw]
	if path == "/mcp" && g.enabled("mcp") {
		u := origin(g.url.Scheme + "://" + r.Host)
		if !allowed || u == nil || strings.ContainsAny(r.Host, "/?#") || !g.hosts[u.Host] {
			h.Set("Cache-Control", "no-store")
			h.Set("Vary", "Origin")
			w.WriteHeader(403)
			return
		}
	}
	if g.origins["*"] {
		h.Set("Access-Control-Allow-Origin", "*")
	} else if g.origins[raw] {
		h.Set("Access-Control-Allow-Origin", raw)
	}
	h.Set("Vary", "Origin")
	h.Set("Access-Control-Expose-Headers", "link, mcp-session-id, mcp-protocol-version, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset")
	if g.enabled("aiCatalog") && h.Get("Link") == "" {
		h.Set("Link", "<"+g.Absolute(CatalogPath)+`>; rel="ai-catalog"; type="`+CatalogType+`"`)
	}
	if verb == "OPTIONS" {
		methods, fields := "GET, POST, DELETE, OPTIONS", "content-type, authorization, x-api-key, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id"
		if g.enabled("a2a") && (path == "/a2a" || path == AgentCardPath || path == LegacyAgentPath) {
			methods, fields = "GET, HEAD, OPTIONS", "accept, content-type, authorization, x-api-key"
			if path == "/a2a" {
				methods = "POST, OPTIONS"
			}
			if path != LegacyAgentPath {
				fields += ", a2a-version"
			}
		}
		h.Set("Allow", methods)
		h.Set("Access-Control-Allow-Methods", methods)
		h.Set("Access-Control-Allow-Headers", fields)
		h.Set("Access-Control-Max-Age", "86400")
		h.Set("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Private-Network")
		private := r.Header.Values("Access-Control-Request-Private-Network")
		if g.opts.AllowPrivateNetwork && g.origins[raw] && raw != "*" && r.Header.Get("Access-Control-Request-Method") != "" && len(private) == 1 && private[0] == "true" {
			h.Set("Access-Control-Allow-Origin", raw)
			h.Set("Access-Control-Allow-Private-Network", "true")
		}
		w.WriteHeader(204)
		return
	}
	if r.Body != nil && verb != "GET" && verb != "HEAD" {
		b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, g.opts.MaxBodyBytes))
		if err != nil {
			jsonResponse(w, 413, Object{
				"error":   "payload_too_large",
				"message": fmt.Sprintf("Request body exceeds %d bytes", g.opts.MaxBodyBytes),
			})
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(b))
	}
	var custom route
	found := false
	if !reserved[path] && !((verb == "GET" || verb == "HEAD") && g.builtinDocument(routePath)) {
		custom, found = g.matchRoute(verb, path)
	}
	gated := path == "/mcp" && g.enabled("mcp") && (verb == "GET" || verb == "POST" || verb == "DELETE") ||
		path == ToolCardPath && g.builtinDocument(routePath) && (verb == "GET" || verb == "HEAD") ||
		path == "/a2a" && g.enabled("a2a") && verb == "POST" || custom.protected
	var caller *Principal
	if limiter, ok := g.opts.RateLimit.(*RateLimiter); ok {
		var d RateDecision
		caller, d = limiter.admit(g, r, gated)
		for k, v := range d.Headers() {
			h[k] = v
		}
		if !d.OK {
			jsonResponse(w, 429, Object{"error": "rate_limited", "message": "Too many requests", "retryAfterMs": d.retry()})
			return
		}
	} else {
		if gated {
			caller = g.identify(r)
		}
		if g.opts.RateLimit != nil {
			headers, ok := g.opts.RateLimit.Check(r, caller, gated)
			for k, v := range headers {
				h[k] = v
			}
			if !ok {
				jsonResponse(w, 429, Object{"error": "rate_limited"})
				return
			}
		}
	}
	if path == ToolCardPath && (verb == "GET" || verb == "HEAD") && caller == nil {
		h.Set("Cache-Control", "private, no-store")
		h.Add("Vary", "authorization, x-api-key")
		if r.Header.Get("Authorization") == "" && r.Header.Get("X-Api-Key") == "" {
			guest := anonymous("")
			caller = &guest
		}
	}
	if gated && caller == nil {
		g.unauthorized(w)
		return
	}
	if caller == nil {
		p := anonymous("")
		caller = &p
	}
	switch {
	case found:
		custom.handle(w, r, *caller)
	case path == "/health" && verb == "GET":
		jsonResponse(w, 200, Object{"ok": true, "name": g.opts.Name})
	case path == "/mcp" && g.enabled("mcp") && (verb == "GET" || verb == "POST" || verb == "DELETE"):
		g.MCP.handle(w, r, *caller)
	case path == "/a2a" && verb == "POST" && g.enabled("a2a"):
		g.Agent.handle(w, r, *caller)
	case (verb == "GET" || verb == "HEAD") && g.document(w, r, path, *caller):
	default:
		unknown()
	}
}

// HasAPIKeys reports whether the host configured static credentials without exposing them.
func (g *Gateway) HasAPIKeys() bool { return len(g.keys) > 0 }

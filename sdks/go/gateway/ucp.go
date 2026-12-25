package gateway

// Dedicated UCP bindings. A profile URL selects a local snapshot, never a network destination.
import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

const UCPVersion = "2026-08-25"
const ucpNS = "dev.ucp.shopping"
const ucpLimit = 256 << 10

//go:embed ucp.schema.json
var ucpContract []byte
var ucpSchema = func() Object {
	var data Object
	if json.Unmarshal(ucpContract, &data) != nil || data["version"] != UCPVersion {
		panic("invalid bundled UCP schema")
	}
	return data
}()
var (
	ucpUUID      = regexp.MustCompile(`^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$`)
	ucpID        = regexp.MustCompile(`^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]{0,255}$`)
	ucpMedia     = regexp.MustCompile(`(?i)^application/json(\s*;\s*charset\s*=\s*("utf-8"|utf-8))?$`)
	ucpAgent     = regexp.MustCompile(`^profile="([^"\\\s]+)"$`)
	ucpProvider  = regexp.MustCompile(`^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$`)
	ucpLength    = regexp.MustCompile(`^[0-9]+$`)
	errUCPConfig = errors.New("invalid UCP site, platform, handler or resource configuration")
	errMerchant  = errors.New("invalid merchant UCP response")
)

// UCPError intentionally exposes a message on either binding. All other errors are masked.
type UCPError struct {
	Status        int
	Code, Message string
}

func (e *UCPError) Error() string { return e.Message }
func badUCP() error               { return &UCPError{400, "invalid_request", "Invalid UCP request"} }
func ucpFailure(err error) (*UCPError, Object) {
	var e *UCPError
	if !errors.As(err, &e) || e == nil || e.Status < 200 || e.Status > 599 {
		e = &UCPError{500, "internal_error", "Internal error"}
	}
	return e, Object{"ucp": Object{"version": UCPVersion, "status": "error"}, "messages": []Object{{
		"type": "error", "code": e.Code, "severity": "unrecoverable", "content": e.Message}}}
}

type UCPCatalog func(context.Context, Object) ([]Object, error)
type UCPAuth struct {
	Keys           []APIKey
	Verify         Verify
	Authenticators []Authenticator
	Required       bool
}
type UCPOptions struct {
	Site            string
	Platforms       Object
	Catalog         UCPCatalog
	Commerce        *UCPCommerce
	PaymentHandlers Object
	MCPAuth         UCPAuth
}
type ucpOperation struct {
	name, resource, body, method, path string
	mutation                           bool
	pattern                            *regexp.Regexp
	schema                             Object
}
type UCPGateway struct {
	site                      string
	pins, providers, document Object
	operations                []ucpOperation
	catalog                   UCPCatalog
	merchant                  UCPCommerce
	callbacks                 map[string]UCPHandler
	handoff                   bool
	mcp                       *Gateway
}

func ucpURL(raw string) *url.URL {
	if raw == "" || strings.IndexFunc(raw, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) || r == '\\' }) >= 0 {
		return nil
	}
	u, e := url.Parse(raw)
	if e != nil || u.Hostname() == "" || u.User != nil {
		return nil
	}
	if _, e = url.PathUnescape(raw); e != nil {
		return nil
	}
	if p := u.Port(); p != "" {
		if _, e = strconv.ParseUint(p, 10, 16); e != nil {
			return nil
		}
	}
	return u
}

func ucpHTTPS(value any, ns string) bool {
	u := ucpURL(str(value))
	if u == nil || u.Scheme != "https" {
		return false
	}
	if ns == "" {
		return true
	}
	name := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if !strings.Contains(name, ".") || strings.Trim(name, "0123456789.") == "" {
		return false
	}
	parts := strings.Split(name, ".")
	slices.Reverse(parts)
	return strings.HasPrefix(ns+".", strings.Join(parts, ".")+".")
}

func ucpSite(s string) string {
	u := origin(s)
	if u == nil || s != u.String() && s != u.String()+"/" || u.Scheme != "https" && !slices.Contains([]string{"localhost", "127.0.0.1", "::1"}, u.Hostname()) {
		return ""
	}
	if port := u.Port(); port != "" {
		if n, e := strconv.ParseUint(port, 10, 16); e != nil || strconv.Itoa(int(n)) != port {
			return ""
		}
	}
	return u.String()
}

func pinUCP(pins Object, site string) (Object, error) {
	data := clone(pins)
	if len(data) == 0 {
		return nil, errUCPConfig
	}
	for raw, doc := range data {
		ns := ucpSite(strings.TrimSuffix(raw, "/.well-known/ucp"))
		row := obj(obj(doc)["ucp"])
		_, version := row["version"].(string)
		if ns == "" || raw != ns+"/.well-known/ucp" || strings.HasPrefix(ns, "http:") && !strings.HasPrefix(site, "http:") ||
			!version || obj(row["services"]) == nil || obj(row["capabilities"]) == nil || obj(row["payment_handlers"]) == nil {
			return nil, errUCPConfig
		}
		data[raw] = row
	}
	return data, nil
}

func ucpHandlerID(v any) bool {
	id := str(v)
	return id != "" && len(utf16.Encode([]rune(id))) <= 256 && strings.IndexFunc(id, func(r rune) bool { return unicode.IsSpace(r) || r < 32 || r == 127 }) < 0
}
func ucpProviders(entries Object) (Object, error) {
	output := Object{}
	if entries == nil {
		return output, nil
	}
	data := clone(entries)
	if data == nil {
		return nil, errUCPConfig
	}
	seen := map[string]bool{}
	for name, value := range data {
		if !ucpProvider.MatchString(name) || len(list(value)) == 0 {
			return nil, errUCPConfig
		}
		rows := []any{}
		for _, entry := range list(value) {
			h := obj(entry)
			id := str(h["id"])
			_, e := time.Parse(time.DateOnly, str(h["version"]))
			if e != nil || seen[id] || !ucpHandlerID(id) {
				return nil, errUCPConfig
			}
			for _, key := range []string{"schema", "spec"} {
				if !ucpHTTPS(h[key], name) || strings.ContainsAny(str(h[key]), "?#") {
					return nil, errUCPConfig
				}
			}
			seen[id] = true
			rows = append(rows, Object{"id": id, "version": h["version"], "schema": h["schema"], "spec": h["spec"]})
		}
		output[name] = rows
	}
	return output, nil
}

func ucpProfile(site string, caps []string, handlers Object) Object {
	profile := clone(obj(ucpSchema["profile"]))
	values := Object{}
	for _, name := range caps {
		key := ucpNS + "." + name
		values[key] = obj(profile["capabilities"])[key]
	}
	profile["capabilities"] = values
	if site != "" {
		for _, v := range list(obj(profile["services"])[ucpNS]) {
			row := obj(v)
			endpoint := site + "/ucp"
			if row["transport"] == "mcp" {
				endpoint += "/mcp"
			}
			row["endpoint"] = endpoint
		}
	}
	profile["payment_handlers"] = handlers
	return Object{"ucp": profile}
}

// UCPCatalogPlatform returns a detached catalog-only platform with both transports.
func UCPCatalogPlatform() Object {
	return ucpProfile("", []string{"catalog.search", "catalog.lookup"}, Object{})
}

func (g *UCPGateway) negotiate(platform, transport, resource string) (Object, error) {
	pin := obj(g.pins[platform])
	if pin == nil {
		return nil, &UCPError{403, "platform_unsupported", "Unrecognized UCP platform"}
	}
	if pin["version"] != UCPVersion {
		return nil, &UCPError{400, "version_unsupported", "Unsupported UCP version"}
	}
	supports := func(k, ns string) bool {
		for _, val := range list(obj(pin[k])[ns]) {
			v := obj(val)
			if v["version"] == UCPVersion && (k != "services" || v["transport"] == transport) && ucpHTTPS(v["schema"], ns) && ucpHTTPS(v["spec"], "") {
				return true
			}
		}
		return false
	}
	key := ucpNS + "." + resource
	if !supports("services", ucpNS) || !supports("capabilities", key) {
		return nil, &UCPError{400, "capabilities_incompatible", "No matching UCP binding or capability"}
	}
	out := Object{"version": UCPVersion, "status": "success", "capabilities": Object{key: []Object{{"version": UCPVersion}}}}
	if resource == "checkout" {
		selected := Object{}
		for name, hs := range g.providers {
			var matches []any
			for _, v := range list(hs) {
				h := obj(v)
				for _, candidate := range list(obj(pin["payment_handlers"])[name]) {
					peer := obj(candidate)
					if ucpHandlerID(peer["id"]) && peer["version"] == h["version"] && peer["schema"] == h["schema"] && peer["spec"] == h["spec"] {
						matches = append(matches, h)
						break
					}
				}
			}
			if len(matches) > 0 {
				selected[name] = matches
			}
		}
		out["payment_handlers"] = selected
	}
	return out, nil
}

func (o ucpOperation) toolSchema() Object {
	needs := []string{"ucp-agent"}
	if o.mutation {
		needs = append(needs, "idempotency-key")
	}
	props := Object{"meta": Object{"type": "object", "required": needs, "properties": Object{
		"ucp-agent":       Object{"type": "object", "properties": Object{"profile": Object{"type": "string"}}, "required": []string{"profile"}},
		"idempotency-key": Object{"type": "string", "format": "uuid"}}}}
	fields := []string{"meta"}
	if o.body != "" {
		props[o.body] = o.schema
		fields = append(fields, o.body)
	}
	if strings.Contains(o.path, "{id}") {
		props["id"] = Object{"type": "string", "minLength": 1, "maxLength": 256}
		fields = append(fields, "id")
	}
	return clone(Object{"type": "object", "properties": props, "required": fields, "additionalProperties": false})
}

// NewUCPGateway creates an isolated http.Handler with only the declared operations.
func NewUCPGateway(o UCPOptions) (*UCPGateway, error) {
	g := &UCPGateway{site: ucpSite(o.Site), catalog: o.Catalog}
	if g.site == "" || o.PaymentHandlers != nil && (o.Commerce == nil || o.Commerce.Checkout == nil) {
		return nil, errUCPConfig
	}
	var err error
	if g.pins, err = pinUCP(o.Platforms, g.site); err != nil {
		return nil, err
	}
	if g.providers, err = ucpProviders(o.PaymentHandlers); err != nil {
		return nil, err
	}
	if o.Commerce != nil {
		if err = g.prepareCommerce(*o.Commerce); err != nil {
			return nil, err
		}
	}
	a := o.MCPAuth
	g.mcp, err = New(Options{Name: "UCP shopping", URL: g.site, BasePath: "/ucp", ServerName: "agentgate",
		Instructions: "Use the pinned UCP version " + UCPVersion + ". See " + g.site + "/.well-known/ucp.",
		Disabled:     []string{"aiCatalog", "a2a", "llmsTxt"}, Keys: a.Keys, Required: a.Required, Authenticators: a.Authenticators, Verify: a.Verify,
		Validate: func(s Object, v any, output bool) error {
			if Validate(s, v, output) != nil {
				return errors.New("Invalid UCP arguments")
			}
			return nil
		}})
	if err != nil {
		return nil, err
	}
	var caps []string
	for _, v := range list(ucpSchema["operations"]) {
		d := obj(v)
		op := ucpOperation{name: str(d["name"]), resource: str(d["capability"]), body: str(d["body"]),
			method: str(d["method"]), path: str(d["path"]), mutation: d["mutation"] == true, schema: obj(d["schema"])}
		if (g.catalog == nil || !strings.HasPrefix(op.resource, "catalog.")) && g.callbacks[op.name] == nil {
			continue
		}
		if op.name == "create_checkout" && g.merchant.Cart == nil {
			op.schema = obj(ucpSchema["noCart"])
		}
		op.pattern = regexp.MustCompile("^/ucp" + strings.ReplaceAll(op.path, "{id}", "([^/]+)") + "$")
		caps = append(caps, op.resource)
		g.operations = append(g.operations, op)
		err = g.mcp.Tool(Tool{Name: op.name, Public: true, InputSchema: op.toolSchema(),
			Description: "UCP shopping: " + strings.ReplaceAll(op.name, "_", " ") + ". Supply the platform profile in meta.",
			Annotations: Object{"readOnlyHint": !op.mutation, "destructiveHint": op.mutation, "idempotentHint": !op.mutation, "openWorldHint": true},
			Handle:      func(call *Call, args Object) (Object, error) { return g.tool(op, call, args), nil }})
		if err != nil {
			return nil, err
		}
	}
	if len(caps) == 0 {
		return nil, errUCPConfig
	}
	g.document = ucpProfile(g.site, caps, g.providers)
	return g, nil
}

type ucpRawKey struct{}
type ucpMCPWriter struct {
	http.ResponseWriter
	server *MCPServer
	sent   bool
}

func (w *ucpMCPWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *ucpMCPWriter) WriteHeader(status int) {
	if w.sent {
		return
	}
	w.sent = true
	if id := w.Header().Get("Mcp-Session-Id"); id != "" {
		w.server.Close(id)
		w.Header().Del("Mcp-Session-Id")
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.ResponseWriter.WriteHeader(status)
}
func (w *ucpMCPWriter) Write(b []byte) (int, error) {
	if !w.sent {
		w.WriteHeader(200)
	}
	return w.ResponseWriter.Write(b)
}

func ucpPlatform(h http.Header) string {
	if m := ucpAgent.FindStringSubmatch(h.Get("Ucp-Agent")); len(m) > 1 {
		return m[1]
	}
	return ""
}
func (g *UCPGateway) tool(op ucpOperation, call *Call, args Object) Object {
	r := call.Request
	meta := obj(args["meta"])
	platform := str(obj(meta["ucp-agent"])["profile"])
	key := str(meta["idempotency-key"])
	raw, ok := r.Context().Value(ucpRawKey{}).([]byte)
	fail := func(err error) Object {
		e, data := ucpFailure(err)
		if e.Status == 200 {
			return data
		}
		code := -32602
		if e.Status >= 500 {
			code = -32603
		}
		return Object{"content": []any{}, "error": Object{"code": code, "message": e.Message, "data": data}}
	}
	if !ok || len(r.Header.Values("Ucp-Agent")) > 0 && ucpPlatform(r.Header) != platform ||
		len(r.Header.Values("Idempotency-Key")) > 0 && (!has(meta, "idempotency-key") || r.Header.Get("Idempotency-Key") != key) {
		return fail(badUCP())
	}
	env, e := g.negotiate(platform, "mcp", op.resource)
	if e != nil {
		return fail(e)
	}
	body := Object{}
	if op.body != "" {
		body = obj(args[op.body])
	}
	data, e := g.execute(call.Context, op, env, r, "mcp", platform, key, str(args["id"]), raw, body)
	if e != nil {
		return fail(e)
	}
	return data
}

func (g *UCPGateway) execute(ctx context.Context, op ucpOperation, env Object, r *http.Request, transport, platform, key, id string, raw []byte, body Object) (result Object, err error) {
	// REST and MCP must both return a masked UCP error even when an
	// application callback panics. Never expose the recovered value.
	defer func() {
		if recover() != nil {
			result, err = nil, errMerchant
		}
	}()
	allowed := map[string]bool{}
	for _, hs := range obj(env["payment_handlers"]) {
		for _, h := range list(hs) {
			allowed[str(obj(h)["id"])] = true
		}
	}
	if op.resource == "checkout" {
		for _, v := range list(obj(body["payment"])["instruments"]) {
			if !allowed[str(obj(v)["handler_id"])] {
				return nil, &UCPError{400, "payment_handler_unsupported", "No matching payment handler"}
			}
		}
	}
	if op.mutation && !ucpUUID.MatchString(key) || strings.Contains(op.path, "{id}") && !ucpID.MatchString(id) {
		return nil, badUCP()
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var out Object
	var e error
	if strings.HasPrefix(op.resource, "catalog.") {
		out, e = g.runCatalog(ctx, op, body)
	} else {
		headers := r.Header.Clone()
		headers.Set("Host", r.Host)
		request := &UCPRequest{Operation: op.name, Transport: transport, Platform: platform, ID: id, IdempotencyKey: key,
			Method: r.Method, URL: g.site + r.URL.RequestURI(), Headers: headers, RawBody: bytes.Clone(raw), Body: body}
		out, e = g.runCommerce(ctx, op, request, allowed)
	}
	if e != nil {
		return nil, e
	}
	out["ucp"] = env
	return out, nil
}

func ucpRead(w http.ResponseWriter, r *http.Request, body bool) ([]byte, Object, error) {
	h := r.Header
	if body && !ucpMedia.MatchString(h.Get("Content-Type")) || len(h.Values("Content-Encoding")) > 0 && !strings.EqualFold(h.Get("Content-Encoding"), "identity") {
		return nil, nil, &UCPError{415, "invalid_request", "Expected uncompressed UTF-8 application/json"}
	}
	large := &UCPError{413, "request_too_large", "UCP body exceeds 256 KiB"}
	size := r.ContentLength
	if len(h.Values("Content-Length")) > 0 {
		raw := h.Get("Content-Length")
		if !ucpLength.MatchString(raw) {
			return nil, nil, badUCP()
		}
		n, e := strconv.ParseUint(raw, 10, 63)
		if e != nil {
			return nil, nil, large
		}
		size = int64(n)
	}
	if size > ucpLimit {
		return nil, nil, large
	}
	if r.Body == nil {
		if size > 0 || body {
			return nil, nil, badUCP()
		}
		return nil, Object{}, nil
	}
	controller := http.NewResponseController(w)
	armed := controller.SetReadDeadline(time.Now().Add(10*time.Second)) == nil
	data, e := io.ReadAll(io.LimitReader(r.Body, ucpLimit+1))
	if e != nil {
		if t, ok := e.(interface{ Timeout() bool }); ok && t.Timeout() {
			return nil, nil, &UCPError{408, "request_timeout", "UCP body read timed out"}
		}
		return nil, nil, badUCP()
	}
	if len(data) > ucpLimit {
		return nil, nil, large
	}
	if size >= 0 && size != int64(len(data)) || r.Context().Err() != nil || !body && len(data) > 0 {
		return nil, nil, badUCP()
	}
	// On an incomplete read, keep the deadline in place. Otherwise net/http
	// can block draining the remaining body before sending the error.
	if armed {
		_ = controller.SetReadDeadline(time.Time{})
	}
	if !body {
		return data, Object{}, nil
	}
	obj, e := jsonwire.StrictObject(data)
	if e != nil {
		return nil, nil, badUCP()
	}
	return data, obj, nil
}
func ucpReply(w http.ResponseWriter, status int, result Object, allow string) {
	w.Header().Set("Cache-Control", "private, no-store")
	if allow != "" {
		w.Header().Set("Allow", allow)
	}
	jsonResponse(w, status, result)
}
func (g *UCPGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	expected, _ := url.Parse(g.site)
	if strings.ToLower(r.Host) != expected.Host || r.URL.Scheme != "" && r.URL.Scheme != expected.Scheme ||
		r.URL.Host != "" && !strings.EqualFold(r.URL.Host, expected.Host) {
		ucpReply(w, 403, Object{"error": "forbidden"}, "")
		return
	}
	path := r.URL.EscapedPath()
	denied := func(allow string) { ucpReply(w, 405, Object{"error": "method_not_allowed"}, allow) }
	if path == "/.well-known/ucp" {
		if r.Method != "GET" && r.Method != "HEAD" {
			denied("GET, HEAD")
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=300")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Method == "GET" {
			jsonResponse(w, 200, g.document)
		} else {
			w.WriteHeader(200)
		}
		return
	}
	h := r.Header
	fail := func(err error) { e, data := ucpFailure(err); ucpReply(w, e.Status, data, "") }
	for _, k := range []string{"Host", "Origin", "Ucp-Agent", "Request-Id", "Content-Type", "Content-Encoding", "Content-Length", "Authorization", "X-Api-Key", "Signature", "Idempotency-Key"} {
		if len(h.Values(k)) > 1 {
			fail(badUCP())
			return
		}
	}
	if len(h.Values("Authorization")) > 0 && len(h.Values("X-Api-Key")) > 0 {
		fail(badUCP())
		return
	}
	if len(h.Values("Origin")) > 0 && h.Get("Origin") != g.site {
		ucpReply(w, 403, Object{"error": "forbidden"}, "")
		return
	}
	if path == "/ucp/mcp" {
		if r.Method == "OPTIONS" {
			g.mcp.ServeHTTP(w, r)
			return
		}
		if r.Method != "POST" {
			denied("POST, OPTIONS")
			return
		}
		raw, b, e := ucpRead(w, r, true)
		if e != nil {
			fail(e)
			return
		}
		if b["method"] == "tools/call" {
			_, txt := b["id"].(string)
			n, num := numeric(b["id"])
			if !txt && (!num || math.Trunc(n) != n || math.Abs(n) >= 1<<53) {
				fail(badUCP())
				return
			}
		}
		clone := r.WithContext(context.WithValue(r.Context(), ucpRawKey{}, raw))
		clone.Body = io.NopCloser(bytes.NewReader(raw))
		g.mcp.ServeHTTP(&ucpMCPWriter{ResponseWriter: w, server: g.mcp.MCP}, clone)
		return
	}
	var methods []string
	for _, op := range g.operations {
		m := op.pattern.FindStringSubmatch(path)
		if m == nil {
			continue
		}
		if op.method != r.Method {
			methods = append(methods, op.method)
			continue
		}
		platform := ucpPlatform(h)
		if platform == "" || !ucpUUID.MatchString(h.Get("Request-Id")) {
			fail(badUCP())
			return
		}
		env, e := g.negotiate(platform, "rest", op.resource)
		if e != nil {
			fail(e)
			return
		}
		key := h.Get("Idempotency-Key")
		if op.mutation && !ucpUUID.MatchString(key) {
			fail(badUCP())
			return
		}
		data, body, e := ucpRead(w, r, op.body != "")
		if e != nil {
			fail(e)
			return
		}
		id := ""
		if len(m) > 1 {
			id = m[1]
		}
		out, e := g.execute(r.Context(), op, env, r, "rest", platform, key, id, data, body)
		if e != nil {
			fail(e)
			return
		}
		status := 200
		if strings.HasPrefix(op.name, "create_") {
			status = 201
		}
		ucpReply(w, status, out, "")
		return
	}
	if len(methods) > 0 {
		denied(strings.Join(methods, ", "))
		return
	}
	ucpReply(w, 404, Object{"error": "not_found"}, "")
}

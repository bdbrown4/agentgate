package gateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"math"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

const (
	versionKey = "io.modelcontextprotocol/protocolVersion"
	capsKey    = "io.modelcontextprotocol/clientCapabilities"
	infoKey    = "io.modelcontextprotocol/serverInfo"
)

type session struct {
	owner, version string
	lastUsed       time.Time
	touched        uint64
	anonymous      bool
	inUse          int
	streams        map[chan []byte]bool
}
type activeKey struct {
	owner, session string
	id             any
}
type MCPServer struct {
	g        *Gateway
	draining bool
	sequence uint64
	mu       sync.Mutex
	sessions map[string]*session
	active   map[activeKey]map[*Call]context.CancelFunc
}

func newMCP(g *Gateway) *MCPServer {
	return &MCPServer{g: g, sessions: map[string]*session{}, active: map[activeKey]map[*Call]context.CancelFunc{}}
}
func (m *MCPServer) start(p Principal, requested string) (string, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !slices.Contains(m.g.versions, requested) {
		requested = m.g.versions[0]
	}
	if m.draining {
		return "", ""
	}
	var idle string
	used := 0
	for id, s := range m.sessions {
		busy := len(s.streams) > 0 || s.inUse > 0
		if !busy && time.Since(s.lastUsed) > time.Hour {
			delete(m.sessions, id)
			continue
		}
		if p.Anonymous != s.anonymous || !p.Anonymous && s.owner != p.ID {
			continue
		}
		used++
		if !busy && (idle == "" || s.touched < m.sessions[idle].touched) {
			idle = id
		}
	}
	if used >= m.g.opts.MaxSessionsPerPrincipal || len(m.sessions) >= m.g.opts.MaxSessions {
		if idle == "" {
			return "", ""
		}
		delete(m.sessions, idle)
	}
	sid := randomID()
	if p.Anonymous {
		p = anonymous(sid)
	}
	m.sequence++
	m.sessions[sid] = &session{owner: p.ID, version: requested, lastUsed: time.Now(), touched: m.sequence, anonymous: p.Anonymous, streams: map[chan []byte]bool{}}
	return sid, requested
}
func (m *MCPServer) IDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	ids := []string{}
	for key := range m.sessions {
		ids = append(ids, key)
	}
	return ids
}
func (m *MCPServer) Send(sid string, message Object) bool {
	b := frame(message)
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.sessions[sid]
	if s == nil {
		return false
	}
	for ch := range s.streams {
		select {
		case ch <- b:
		default:
			delete(s.streams, ch)
			close(ch)
		}
	}
	return true
}
func (m *MCPServer) Broadcast(message Object) {
	for _, sid := range m.IDs() {
		m.Send(sid, message)
	}
}
func (m *MCPServer) Close(sid string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.sessions[sid]
	if s == nil {
		return false
	}
	delete(m.sessions, sid)
	for ch := range s.streams {
		delete(s.streams, ch)
		close(ch)
	}
	return true
}

// Shutdown prevents new sessions and closes notification streams. Register
// this method with http.Server.RegisterOnShutdown when embedding the gateway.
func (m *MCPServer) Shutdown() {
	m.mu.Lock()
	m.draining = true
	m.mu.Unlock()
	for _, sid := range m.IDs() {
		m.Close(sid)
	}
}
func (m *MCPServer) find(sid string, p Principal) *session {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.sessions[sid]
	if s == nil || s.owner != p.ID {
		return nil
	}
	s.inUse++
	m.sequence++
	s.touched = m.sequence
	s.lastUsed = time.Now()
	return s
}
func (m *MCPServer) release(s *session) {
	m.mu.Lock()
	s.inUse--
	m.sequence++
	s.touched = m.sequence
	s.lastUsed = time.Now()
	m.mu.Unlock()
}

// Count a bounded JSON-RPC batch before admitting any of its entries. Invalid
// or oversized bodies still consume one unit and fail normal validation.
func mcpBatchUnits(body []byte) int {
	data := bytes.TrimSpace(body)
	if len(data) == 0 || data[0] != '[' {
		return 1
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	if _, err := dec.Token(); err != nil {
		return 1
	}
	var entry json.RawMessage
	count := 0
	for dec.More() {
		if count >= 256 || dec.Decode(&entry) != nil {
			return 1
		}
		count++
	}
	return max(1, count)
}

func decodeRequest(r *http.Request) (any, error) {
	var body any
	dec := json.NewDecoder(r.Body)
	dec.UseNumber()
	if err := dec.Decode(&body); err != nil {
		return nil, err
	}
	if dec.Decode(new(any)) != io.EOF {
		return nil, errors.New("extra input")
	}
	// Preserve large numeric JSON-RPC IDs verbatim, including the matching
	// cancellation reference. Normalize all other numbers as before.
	normalize := func(envelope Object) error {
		type exactID struct {
			record Object
			field  string
			raw    json.Number
		}
		var ids []exactID
		save := func(record Object, field string) {
			if n, ok := record[field].(json.Number); ok {
				if f, err := n.Float64(); err != nil || math.Abs(f) >= 1<<53 {
					ids = append(ids, exactID{record, field, n})
					delete(record, field)
				}
			}
		}
		save(envelope, "id")
		if envelope["method"] == "notifications/cancelled" {
			save(obj(envelope["params"]), "requestId")
		}
		if _, e := jsonwire.Normalize(envelope); e != nil {
			return e
		}
		for _, item := range ids {
			item.record[item.field] = item.raw
		}
		return nil
	}
	if batch, ok := body.([]any); ok {
		for _, entry := range batch {
			if err := normalize(obj(entry)); err != nil {
				return nil, err
			}
		}
	} else if err := normalize(obj(body)); err != nil {
		return nil, err
	}
	return body, nil
}
func rpcID(o Object) any {
	switch id := o["id"].(type) {
	case float64, json.Number, string:
		return id
	}
	return nil
}
func countableID(id any) bool {
	var value float64
	switch v := id.(type) {
	case string:
		return true
	case json.Number:
		number, err := v.Float64()
		if err != nil {
			return false
		}
		value = number
	case float64:
		value = v
	default:
		return false
	}
	return math.Trunc(value) == value && math.Abs(value) <= 9007199254740991
}
func rpcError(id any, code int, message string) Object {
	return Object{"jsonrpc": "2.0", "id": id, "error": Object{"code": code, "message": message}}
}
func rpcSuccess(id any, data any) Object { return Object{"jsonrpc": "2.0", "id": id, "result": data} }
func failure(message string) Object {
	return Object{"isError": true, "content": []Object{{"type": "text", "text": message}}}
}

func frame(obj any) []byte {
	return []byte("event: message\ndata: " + string(responseJSON(obj)) + "\n\n")
}
func streamHeaders(h http.Header) {
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
}
func writeFlush(w http.ResponseWriter, b []byte) error {
	if _, e := w.Write(b); e != nil {
		return e
	}
	err := http.NewResponseController(w).Flush()
	if errors.Is(err, http.ErrNotSupported) {
		// Middleware may buffer frames. A successful Write still delivered the
		// bytes to the next layer, so continue to the terminal response.
		return nil
	}
	return err
}
func decodedName(s string) string {
	if len(s) >= 11 && strings.HasPrefix(s, "=?base64?") && strings.HasSuffix(s, "?=") {
		v, err := base64.StdEncoding.DecodeString(s[9 : len(s)-2])
		if err != nil {
			return ""
		}
		return string(v)
	}
	return s
}
func (m *MCPServer) channel(w http.ResponseWriter, r *http.Request, sid string, s *session, p Principal) {
	if r.Header.Get("Mcp-Protocol-Version") >= Current {
		w.WriteHeader(405)
		return
	}
	if r.Method == "DELETE" && p.Anonymous {
		w.Header().Set("Allow", "GET, POST")
		w.WriteHeader(405)
		return
	}
	if r.Method == "GET" {
		q, explicit := media(strings.Join(r.Header.Values("Accept"), ","), "text/event-stream")
		if sid == "" || q == 0 || !explicit {
			jsonResponse(w, 400, rpcError(nil, -32600, "Session id and text/event-stream required"))
			return
		}
	}
	if s == nil {
		jsonResponse(w, 404, rpcError(nil, -32001, "Session not found"))
		return
	}
	if r.Method == "DELETE" {
		m.Close(sid)
		w.WriteHeader(204)
		return
	}
	ch := make(chan []byte, 64)
	m.mu.Lock()
	if m.sessions[sid] != s || len(s.streams) >= 5 {
		m.mu.Unlock()
		jsonResponse(w, 400, rpcError(nil, -32600, "Session stream unavailable"))
		return
	}
	s.streams[ch] = true
	m.mu.Unlock()
	defer func() { m.mu.Lock(); delete(s.streams, ch); m.mu.Unlock() }()
	streamHeaders(w.Header())
	if writeFlush(w, []byte(": connected\n\n")) != nil {
		return
	}
	ticker := time.NewTicker(time.Second * 15)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if writeFlush(w, []byte(": ping\n\n")) != nil {
				return
			}
		case v, ok := <-ch:
			if !ok || writeFlush(w, v) != nil {
				return
			}
		}
	}
}
func (m *MCPServer) handle(w http.ResponseWriter, r *http.Request, p Principal) {
	sid := r.Header.Get("Mcp-Session-Id")
	s := m.find(sid, p)
	if s != nil {
		defer m.release(s)
	}
	if r.Method != "POST" {
		m.channel(w, r, sid, s, p)
		return
	}
	raw, err := decodeRequest(r)
	if err != nil {
		jsonResponse(w, 400, rpcError(nil, -32700, "Parse error"))
		return
	}
	body := obj(raw)
	id := rpcID(body)
	params := obj(body["params"])
	meta := obj(params["_meta"])
	method := str(body["method"])
	version := r.Header.Get("Mcp-Protocol-Version")
	mv := str(meta[versionKey])
	modern := version >= Current || version == "" && mv >= Current
	bad := func(code int, msg string) { jsonResponse(w, 400, rpcError(id, code, msg)) }
	if !modern && sid != "" && s == nil {
		jsonResponse(w, 404, rpcError(nil, -32001, "Session not found"))
		return
	}
	if version != "" && !slices.Contains(m.g.versions, version) {
		if modern {
			failure := rpcError(id, -32022, "Unsupported protocol version")
			obj(failure["error"])["data"] = Object{"requested": version, "supported": m.g.versions}
			jsonResponse(w, 400, failure)
		} else {
			bad(-32600, "Unsupported MCP-Protocol-Version: "+version)
		}
		return
	}
	if modern {
		if version == "" {
			jsonResponse(w, 400, rpcError(nil, -32020, "MCP-Protocol-Version header is required"))
			return
		}
		if mv == "" || obj(meta[capsKey]) == nil {
			bad(-32602, "Invalid params: missing protocol version or client capabilities")
			return
		}
		if mv != version || method == "" || method != r.Header.Get("Mcp-Method") {
			bad(-32020, "Protocol or method header mismatch")
			return
		}
		key := map[string]string{"tools/call": "name", "resources/read": "uri", "prompts/get": "name"}[method]
		if key != "" && has(params, key) && (r.Header.Get("Mcp-Name") == "" || decodedName(r.Header.Get("Mcp-Name")) != params[key]) {
			bad(-32020, "Mcp-Name header mismatch")
			return
		}
	}
	vary(w.Header(), "Accept")
	accept := strings.Join(r.Header.Values("Accept"), ",")
	if accept == "" {
		accept = "application/json"
	}
	sse, explicit := media(accept, "text/event-stream")
	rpc, _ := media(accept, "application/json")
	if sse == 0 && rpc == 0 {
		jsonResponse(w, 406, rpcError(id, -32000, "Accept must allow application/json or text/event-stream"))
		return
	}
	stream := sse > rpc || sse == rpc && explicit && has(meta, "progressToken")
	if stream {
		streamHeaders(w.Header())
	}
	reply := func(v any) {
		if v == nil || obj(v) == nil && list(v) == nil {
			w.WriteHeader(202)
			return
		}
		if stream {
			if a, ok := v.([]any); ok {
				for _, v := range a {
					_, _ = w.Write(frame(v))
				}
			} else {
				_, _ = w.Write(frame(v))
			}
			return
		}
		jsonResponse(w, 200, v)
	}
	if batch, ok := raw.([]any); ok {
		if s != nil {
			if version != "" && s.version != version {
				bad(-32600, "Version does not match session")
				return
			}
			version = s.version
		}
		if version >= "2025-06-18" || len(batch) == 0 || len(batch) > 256 {
			reply(rpcError(nil, -32600, "Invalid or unsupported batch"))
			return
		}
		replies := []any{}
		for _, item := range batch {
			if v := m.dispatch(r, w, p, sid, obj(item), false, false); v != nil {
				replies = append(replies, v)
			}
		}
		if len(replies) == 0 {
			w.WriteHeader(202)
		} else {
			reply(replies)
		}
		return
	}
	payload := m.dispatch(r, w, p, sid, body, modern, stream && has(meta, "progressToken"))
	if stream && payload != nil {
		w.Header().Set("Cache-Control", "no-cache")
	}
	reply(payload)
}
func (m *MCPServer) dispatch(r *http.Request, w http.ResponseWriter, p Principal, sid string, b Object, modern, progress bool) (response Object) {
	id := rpcID(b)
	method, isMethod := b["method"].(string)
	params := obj(b["params"])
	g := m.g
	pending := false
	if counter := g.opts.MCPAnalytics; counter != nil && countableID(id) && b["jsonrpc"] == "2.0" {
		defer func() { counter.observe(r, method, modern, response, pending) }()
	}
	done := func(v Object) Object {
		if !modern {
			return rpcSuccess(id, v)
		}
		if !has(v, "resultType") {
			v["resultType"] = "complete"
		}
		meta := obj(v["_meta"])
		if meta == nil {
			meta = Object{}
		}
		meta[infoKey] = g.info
		v["_meta"] = meta
		switch method {
		case "server/discover":
			v["ttlMs"] = 3600000
			v["cacheScope"] = "public"
		case "tools/list", "resources/list", "prompts/list", "resources/read":
			v["ttlMs"] = 60000
			v["cacheScope"] = "private"
			w.Header().Set("Cache-Control", "private, no-store")
			vary(w.Header(), "Authorization, X-API-Key")
		}
		return rpcSuccess(id, v)
	}
	if method == "notifications/cancelled" {
		if rid := rpcID(Object{"id": params["requestId"]}); rid != nil {
			m.mu.Lock()
			if modern {
				sid = ""
			}
			var cancel context.CancelFunc
			if group := m.active[activeKey{p.ID, sid, rid}]; len(group) == 1 {
				for _, fn := range group {
					cancel = fn
				}
			}
			m.mu.Unlock()
			if cancel != nil {
				cancel()
			}
		}
		return nil
	}
	if isMethod && !has(b, "id") || !isMethod && b["jsonrpc"] == "2.0" && has(b, "error", "result") {
		return nil
	}
	if !isMethod || b["jsonrpc"] != "2.0" {
		return rpcError(id, -32600, "Invalid Request")
	}
	switch method {
	case "initialize":
		if !modern {
			key, negotiated := m.start(p, str(params["protocolVersion"]))
			if key == "" {
				return rpcError(id, -32000, "Maximum active sessions reached")
			}
			w.Header().Set("Mcp-Session-Id", key)
			return done(Object{"protocolVersion": negotiated, "serverInfo": g.info, "instructions": g.instructions(), "capabilities": g.capabilities()})
		}
	case "ping":
		if !modern {
			return done(Object{})
		}
	case "server/discover":
		if modern {
			return done(Object{"supportedVersions": g.versions, "instructions": g.instructions(), "capabilities": g.capabilities()})
		}
	case "tools/list", "resources/list", "prompts/list":
		kind, _, _ := strings.Cut(method, "/")
		return done(Object{kind: g.Visible(kind, p)})
	case "tools/call", "resources/read", "prompts/get":
		kind, _, _ := strings.Cut(method, "/")
		key := "name"
		if kind == "resources" {
			key = "uri"
		}
		name := str(params[key])
		e, _ := g.entries[kind].Get(name)
		if e == nil || !p.Has(e.scopes...) {
			if e != nil && kind == "tools" {
				g.emit(Object{"type": "tool_call", "tool": name, "agent": p.Name, "ok": false})
			}
			return rpcError(id, -32602, "Unknown "+strings.TrimSuffix(kind, "s")+": "+name)
		}
		args := obj(params["arguments"])
		if params["arguments"] == nil {
			args = Object{}
		}
		meta := obj(params["_meta"])
		call := &Call{Context: r.Context(), Gateway: g, Principal: p, Request: r, ID: id, Meta: meta, Capabilities: obj(meta[capsKey]), Progress: func(float64, float64, string) {}}
		if kind != "tools" {
			if kind == "prompts" {
				for _, item := range list(e.info["arguments"]) {
					a := obj(item)
					key := str(a["name"])
					if a["required"] == true && args[key] == nil {
						return rpcError(id, -32602, "Missing required argument for "+name+": "+key)
					}
				}
			}
			v, err := safeInvoke(e.handle, call, args)
			if err != nil {
				return rpcError(id, -32603, g.message(err, "Internal error", name))
			}
			// Handlers can return cached maps. Modern RPC metadata must be
			// added only to a request-owned copy, including nested _meta.
			wire := clone(v)
			if wire == nil {
				return rpcError(id, -32603, "Internal error")
			}
			return done(wire)
		}
		call.Tool = name
		if args == nil {
			kind := "number"
			switch v := params["arguments"].(type) {
			case []any:
				kind = "array"
			case bool:
				kind = "boolean"
			case string:
				kind = "string"
			case float64:
				if math.Trunc(v) == v {
					kind = "integer"
				}
			}
			return rpcError(id, -32602, "Invalid arguments for "+name+": $: expected object, got "+kind)
		}
		compact := false
		if mode, hasMode := args["responseMode"]; e.project != nil && hasMode {
			if mode != "full" && mode != "compact" {
				return rpcError(id, -32602, `responseMode must be "full" or "compact".`)
			}
			compact = mode == "compact"
			delete(args, "responseMode")
		}
		if modern {
			sid = ""
		}
		stop := m.track(call, sid)
		defer stop()
		ready := m.prepare(call, e, args, params, modern)
		if call.Err() != nil {
			g.emit(Object{"type": "tool_call", "tool": name, "agent": p.Name, "ok": false, "cancelled": true})
			return nil
		}
		if ready.problem != nil {
			return ready.problem
		}
		value := ready.notice
		if g.opts.MCPAnalytics != nil && value != nil {
			pending = obj(obj(value["structuredContent"])["approval"])["status"] == "pending"
		}
		if value == nil {
			value = m.execute(call, w, e, ready.args, progress, compact)
		}
		if value == nil {
			g.emit(Object{"type": "tool_call", "tool": name, "agent": p.Name, "ok": false, "cancelled": true})
			return nil
		}
		g.emit(Object{"type": "tool_call", "tool": name, "agent": p.Name, "ok": value["isError"] != true && !has(value, "error")})
		if err := obj(value["error"]); err != nil {
			return Object{"jsonrpc": "2.0", "id": id, "error": err}
		}
		if has(e.info, "outputSchema") && value["isError"] == true && has(value, "structuredContent") {
			extra := obj(value["_meta"])
			if extra == nil {
				extra = Object{}
			}
			extra["io.github.bdbrown4.agentgate/errorData"] = value["structuredContent"]
			delete(value, "structuredContent")
			value["_meta"] = extra
		}
		return done(value)
	}
	return rpcError(id, -32601, "Method not found: "+method)
}
func logFailure(kind, name string, cause any) {
	// Keep details in the server log. Quote untrusted strings to keep each
	// entry on one line. Never attach arguments, headers or request bodies.
	log.Printf("agentgate: %s %.160q: %.2048q", kind, name, fmt.Sprint(cause))
}
func (g *Gateway) message(err error, base, name string) string {
	logFailure(base, name, err)
	if g.opts.ExposeErrors {
		return err.Error()
	}
	return base
}
func safeInvoke(fn Handler, c *Call, args Object) (value Object, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("handler panic: %v", p)
		}
	}()
	value, err = fn(c, args)
	if value == nil && err == nil {
		err = errors.New("missing result")
	}
	return
}
func (m *MCPServer) parse(c *Call, e *entry, args Object) (out Object, problem Object) {
	problemFor := func(code int, reason string) Object { return rpcError(c.ID, code, reason) }
	defer func() {
		if p := recover(); p != nil {
			logFailure("input parser", e.key, p)
			out = nil
			problem = problemFor(-32603, "Internal error")
		}
	}()
	var err error
	if e.parse == nil {
		out = args
		err = m.g.opts.Validate(e.original, args, false)
	} else {
		out, err = e.parse(c.Context, args)
		var public InputIssue
		if err != nil && !errors.As(err, &public) {
			return nil, problemFor(-32603, m.g.message(err, "Internal error", e.key))
		}
		if err != nil {
			err = public
		}
	}
	if current, _ := m.g.entries["tools"].Get(e.key); current != e {
		return nil, problemFor(-32602, "Unknown tool: "+e.key)
	}
	if err != nil {
		return nil, problemFor(-32602, "Invalid arguments for "+e.key+": "+err.Error())
	}
	if out == nil {
		return nil, problemFor(-32603, "Internal error")
	}
	return out, nil
}

func (m *MCPServer) track(c *Call, session string) func() {
	key := activeKey{c.Principal.ID, session, c.ID}
	ctx, cancel := context.WithCancel(c.Context)
	c.Context = ctx
	c.Request = c.Request.WithContext(ctx)
	m.mu.Lock()
	group := m.active[key]
	if group == nil {
		group = make(map[*Call]context.CancelFunc)
		m.active[key] = group
	}
	group[c] = cancel
	m.mu.Unlock()
	return func() {
		cancel()
		m.mu.Lock()
		delete(group, c)
		if len(group) == 0 {
			delete(m.active, key)
		}
		m.mu.Unlock()
	}
}

type preparedCall struct {
	args, problem, notice Object
}

// Parsing and approval are cancellable but precede the tool execution budget.
// A host callback that ignores cancellation must never start a later stage.
func (m *MCPServer) prepare(c *Call, e *entry, args, params Object, modern bool) preparedCall {
	ready := make(chan preparedCall, 1)
	go func() {
		var result preparedCall
		defer func() {
			if p := recover(); p != nil {
				logFailure("approval", e.key, p)
				result = preparedCall{notice: failure("Approval service unavailable; the call was not executed. Try again later.")}
			}
			ready <- result
		}()
		if c.Err() != nil {
			return
		}
		result.args, result.problem = m.parse(c, e, args)
		if result.problem != nil || c.Err() != nil || m.g.opts.Approvals == nil {
			return
		}
		var err error
		result.notice, err = m.g.opts.Approvals.Authorize(c, clone(e.info), result.args, params, modern)
		if err != nil {
			result.notice = failure("Approval service unavailable; the call was not executed. Try again later.")
		} else if result.notice != nil {
			// A provider may cache its notice across callers. The wire adapter
			// writes resultType and _meta, so it must own both of those maps.
			result.notice = maps.Clone(result.notice)
			if meta := obj(result.notice["_meta"]); meta != nil {
				result.notice["_meta"] = maps.Clone(meta)
			}
		}
		if current, _ := m.g.entries["tools"].Get(e.key); current != e {
			result.problem = rpcError(c.ID, -32602, "Unknown tool: "+e.key)
		}
	}()
	select {
	case <-c.Done():
		return preparedCall{}
	case result := <-ready:
		return result
	}
}

func (m *MCPServer) execute(c *Call, w http.ResponseWriter, e *entry, args Object, progress, small bool) Object {
	// Approval stores may still be releasing database resources with the
	// original Call as their context. Never mutate that context in place.
	next := *c
	c = &next
	ctx, cancel := context.WithTimeout(c.Context, time.Duration(e.timeout)*time.Millisecond)
	c.Context = ctx
	c.Request = c.Request.WithContext(ctx)
	defer cancel()
	output := make(chan Object, 1)
	updates := make(chan Object)
	if progress {
		token := c.Meta["progressToken"]
		c.Progress = func(n, total float64, message string) {
			data := Object{"progressToken": token, "progress": n}
			if total > 0 {
				data["total"] = total
			}
			put(data, "message", message)
			select {
			case updates <- Object{"jsonrpc": "2.0", "method": "notifications/progress", "params": data}:
			case <-ctx.Done():
			}
		}
	}
	go func() {
		defer func() {
			if p := recover(); p != nil {
				logFailure("tool", e.key, p)
				output <- failure("Tool failed")
			}
		}()
		output <- m.evaluate(c, e, args, small)
	}()
	for {
		select {
		case ev := <-updates:
			if writeFlush(w, frame(ev)) != nil {
				return nil
			}
		case out := <-output:
			if ctx.Err() == nil {
				return out
			}
		case <-ctx.Done():
		}
		if ctx.Err() != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return failure(fmt.Sprintf("Tool timed out after %dms", e.timeout))
			}
			return nil
		}
	}
}
func (m *MCPServer) evaluate(c *Call, e *entry, args Object, small bool) Object {
	g := m.g
	stale := func() bool { current, _ := g.entries["tools"].Get(e.key); return current != e || c.Err() != nil }
	if stale() {
		return rpcError(c.ID, -32602, "Unknown tool: "+e.key)
	}
	var v Object
	var err error
	if g.opts.Before != nil {
		v, err = g.opts.Before(c, args)
		if err != nil {
			return failure(g.message(err, "Hook failed", e.key))
		}
	}
	if stale() {
		return rpcError(c.ID, -32602, "Unknown tool: "+e.key)
	}
	if v == nil {
		v, err = e.handle(c, args)
		if c.Err() != nil {
			return nil
		}
		if err != nil {
			return failure(g.message(err, "Tool failed", e.key))
		}
	}
	if c.Err() != nil {
		return nil
	}
	if g.opts.After != nil {
		next, err := g.opts.After(c, args, v)
		if err != nil {
			return failure(g.message(err, "Hook failed", e.key))
		}
		if next != nil {
			v = next
		}
	}
	encoded := responseJSON(v)
	if bytes.Equal(encoded, []byte("null")) || len(encoded) == 0 {
		return failure("Tool failed")
	}
	wire := clone(v)
	if !has(wire, "content", "error", "isError", "structuredContent") {
		wire = Object{"content": []Object{{"type": "text", "text": string(encoded)}}, "structuredContent": wire}
	}
	schema := obj(e.info["outputSchema"])
	if schema == nil || has(wire, "error") || wire["isError"] == true {
		return wire
	}
	data := obj(wire["structuredContent"])
	full := schema
	if e.project != nil {
		full = obj(list(schema["anyOf"])[0])
	}
	invalid := func(err error) Object {
		if errors.Is(err, errWorkLimit) {
			log.Printf("[agentgate] tool %s: output validation exceeded its work limit", e.key)
			return failure("Tool result withheld because output validation exceeded its work limit.")
		}
		return failure("Tool result did not match its output schema.")
	}
	if data == nil {
		return invalid(nil)
	}
	if err := g.opts.Validate(full, data, true); err != nil {
		return invalid(err)
	}
	if small {
		v := e.project(data)
		if err := g.opts.Validate(obj(list(schema["anyOf"])[1]), v, true); err != nil {
			return invalid(err)
		}
		wire["structuredContent"] = v
		wire["content"] = []Object{{"type": "text", "text": string(responseJSON(v))}}
	}
	return wire
}

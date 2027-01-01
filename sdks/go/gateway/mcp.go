package gateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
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

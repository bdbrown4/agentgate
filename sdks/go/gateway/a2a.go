package gateway

import (
	"context"
	"errors"
	"github.com/bdbrown4/agentgate/sdks/go/state"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// TaskStore implementations return an isolated snapshot. Set replaces one task.
type TaskStore interface {
	Get(context.Context, string) (Object, error)
	Set(context.Context, Object) error
}

// StateTaskStore shares task snapshots with other workers using the same namespace.
type StateTaskStore struct {
	Store state.Store
	TTL   time.Duration
}

func (s StateTaskStore) Get(ctx context.Context, id string) (Object, error) {
	v, err := s.Store.Get(ctx, "a2a:task:"+id)
	return obj(v), err
}
func (s StateTaskStore) Set(ctx context.Context, task Object) error {
	id := str(task["id"])
	if id == "" {
		return errors.New("missing task id")
	}
	return s.Store.Set(ctx, "a2a:task:"+id, task, s.TTL)
}

type ReplyModes struct {
	Text      bool `json:"text"`
	Data      bool `json:"data"`
	Supported bool `json:"supported"`
}

// A2AReplyModes checks accepted output modes before starting any tool work.
func A2AReplyModes(accepted []string) ReplyModes {
	text, data := len(accepted) == 0, len(accepted) == 0
	for _, v := range accepted {
		m, _, _ := strings.Cut(v, ";")
		switch strings.ToLower(strings.TrimSpace(m)) {
		case "*/*":
			text, data = true, true
		case "text/plain", "text/*":
			text = true
		case "application/json", "application/*":
			data = true
		}
	}
	return ReplyModes{text, data, text || data}
}

// A2AReplyParts renders a public JSON object or a safe error string.
func A2AReplyParts(value any, accepted []string) ([]Object, error) {
	modes := A2AReplyModes(accepted)
	if msg, ok := value.(string); ok {
		if modes.Data && !modes.Text {
			return []Object{{"kind": "data", "data": Object{"error": msg}}}, nil
		}
		return []Object{{"kind": "text", "text": msg}}, nil
	}
	if !modes.Supported {
		return []Object{{"kind": "text", "text": "Please request text/plain or application/json."}}, nil
	}
	parts := []Object{}
	if modes.Text {
		raw, err := StableStringify(value)
		if err != nil {
			return nil, err
		}
		parts = append(parts, Object{"kind": "text", "text": raw})
	}
	if modes.Data {
		parts = append(parts, Object{"kind": "data", "data": value})
	}
	return parts, nil
}

type MemoryTaskStore struct {
	Limit int
	mu    sync.Mutex
	tasks map[string]Object
	order []string
}

func (s *MemoryTaskStore) Get(_ context.Context, id string) (Object, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return clone(s.tasks[id]), nil
}
func (s *MemoryTaskStore) Set(_ context.Context, task Object) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.tasks == nil {
		s.tasks = map[string]Object{}
	}
	id := str(task["id"])
	if id == "" {
		return errors.New("missing task id")
	}
	if idx := slices.Index(s.order, id); idx >= 0 {
		s.order = slices.Delete(s.order, idx, idx+1)
	}
	s.order = append(s.order, id)
	limit := s.Limit
	if limit <= 0 {
		limit = 1000
	}
	if len(s.order) > limit {
		delete(s.tasks, s.order[0])
		s.order = s.order[1:]
	}
	s.tasks[id] = clone(task)
	return nil
}

type AgentOptions struct {
	Public                             bool
	Provider                           Object
	DocumentationURL                   string
	Skills                             []Object
	Scopes                             []string
	OnMessage, OnGetTask, OnCancelTask Handler
	Stream                             func(*Call, Object, func(Object) error) error
	TaskOwner                          func(Object) string
	Store                              TaskStore
}
type RequestError struct {
	Code    int
	Message string
}

func (e *RequestError) Error() string { return e.Message }

type AgentServer struct {
	g      *Gateway
	opts   AgentOptions
	store  TaskStore
	mu     sync.Mutex
	active map[string]*Call
}

func newAgent(g *Gateway) *AgentServer {
	store := g.opts.A2A.Store
	if store == nil {
		store = &MemoryTaskStore{}
	}
	return &AgentServer{g: g, opts: g.opts.A2A, store: store, active: map[string]*Call{}}
}
func a2aModern(r *http.Request) bool {
	ok, _ := regexp.MatchString(`^0*[1-9]`, strings.TrimSpace(r.Header.Get("A2A-Version")))
	return ok
}
func (s *AgentServer) Card(modern bool) Object {
	g, o := s.g, s.opts
	href := g.Absolute("/a2a")
	modes := []string{"text/plain", "application/json"}
	skills := []Object{}
	for _, v := range g.Provider("skills").List() {
		if v["tags"] == nil {
			v["tags"] = []string{}
		}
		if modern {
			for _, key := range []string{"examples", "inputModes", "outputModes", "securityRequirements"} {
				if !has(v, key) {
					v[key] = []string{}
				}
			}
		}
		skills = append(skills, v)
	}
	description := g.opts.Description
	if description == "" {
		description = g.opts.Name + " agent endpoint."
	}
	card := Object{"name": g.opts.Name, "description": description, "version": "1.0.0", "capabilities": Object{"streaming": true, "pushNotifications": false}, "skills": skills, "defaultInputModes": modes, "defaultOutputModes": modes}
	if o.Provider != nil {
		card["provider"] = o.Provider
	}
	put(card, "documentationUrl", o.DocumentationURL)
	security := "security"
	key := Object{"type": "apiKey", "in": "header", "name": "Authorization", "description": "Bearer <api key>"}
	if modern {
		security = "securityRequirements"
		key = Object{"type": "apiKey", "in": "header", "name": "X-API-Key"}
		card["supportedInterfaces"] = []Object{{"url": href, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}, {"url": href, "protocolBinding": "JSONRPC", "protocolVersion": "0.3"}}
	} else {
		card["url"] = href
		card["protocolVersion"] = "0.3.0"
	}
	if len(g.keys) > 0 {
		card["securitySchemes"] = Object{"apiKey": key, "bearer": Object{"type": "http", "scheme": "bearer"}}
		card[security] = []Object{{"apiKey": []string{}}, {"bearer": []string{}}}
	} else if o.Public && !g.opts.Required && len(o.Scopes) == 0 {
		card["securitySchemes"] = Object{}
		card[security] = []any{}
	}
	return card
}

func fromModern(message Object) Object {
	v := clone(message)
	switch v["role"] {
	case "ROLE_USER":
		v["role"] = "user"
	case "ROLE_AGENT":
		v["role"] = "agent"
	}
	parts := list(v["parts"])
	for i, part := range parts {
		p := obj(part)
		switch {
		case has(p, "text"):
			parts[i] = Object{"kind": "text", "text": p["text"]}
		case has(p, "data"):
			parts[i] = Object{"kind": "data", "data": p["data"]}
		case has(p, "url"):
			parts[i] = Object{"kind": "file", "file": Object{"uri": p["url"]}}
		case has(p, "raw"):
			parts[i] = Object{"kind": "file", "file": Object{"bytes": p["raw"]}}
		}
	}
	for _, k := range []string{"referenceTaskIds", "extensions"} {
		if len(list(v[k])) == 0 {
			delete(v, k)
		}
	}
	return v
}
func toModern(item Object) Object {
	v := clone(item)
	delete(v, "kind")
	switch v["role"] {
	case "agent":
		v["role"] = "ROLE_AGENT"
	case "user":
		v["role"] = "ROLE_USER"
	}
	parts := list(v["parts"])
	for i, part := range parts {
		p := obj(part)
		switch key := str(p["kind"]); key {
		case "text", "data":
			parts[i] = Object{key: p[key]}
		case "file":
			file := obj(p["file"])
			if has(file, "uri") {
				parts[i] = Object{"url": file["uri"]}
			} else if has(file, "bytes") {
				parts[i] = Object{"raw": file["bytes"]}
			}
		}
	}
	if status := obj(v["status"]); status != nil {
		state := str(status["state"])
		if slices.Contains([]string{"submitted", "working", "completed", "failed", "canceled", "input-required", "rejected", "auth-required"}, state) {
			status["state"] = "TASK_STATE_" + strings.ToUpper(strings.ReplaceAll(state, "-", "_"))
		}
		if msg := obj(status["message"]); msg != nil {
			status["message"] = toModern(msg)
		}
	}
	for _, field := range []string{"artifacts", "history"} {
		a := list(v[field])
		for i, x := range a {
			a[i] = toModern(obj(x))
		}
	}
	if art := obj(v["artifact"]); art != nil {
		v["artifact"] = toModern(art)
		v["append"] = v["append"] == true
		v["lastChunk"] = v["lastChunk"] == true
	}
	if item["kind"] == "status-update" {
		v["final"] = v["final"] == true
	}
	return v
}
func eventV1(v Object) Object {
	name := "message"
	switch v["kind"] {
	case "status-update":
		name = "statusUpdate"
	case "artifact-update":
		name = "artifactUpdate"
	case "task":
		name = "task"
	}
	return Object{name: toModern(v)}
}
func (s *AgentServer) owns(task Object, p Principal) bool {
	owner := str(obj(task["metadata"])["owner"])
	if s.opts.TaskOwner != nil {
		owner = s.opts.TaskOwner(task)
	}
	if p.Anonymous {
		return owner == "" || owner == "anon" || owner == "anonymous" || strings.HasPrefix(owner, "anon:")
	}
	return owner == p.ID
}
func missingTask(id string) error { return &RequestError{-32001, "Task not found: " + id} }
func (s *AgentServer) persist(c *Call, v Object) error {
	kind := str(v["kind"])
	id := str(v["taskId"])
	if kind == "task" {
		id = str(v["id"])
	} else if kind != "artifact-update" && kind != "status-update" {
		return nil
	}
	if id == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	task, err := s.store.Get(c, id)
	if err != nil {
		return err
	}
	if task != nil && !s.owns(task, c.Principal) {
		return missingTask(id)
	}
	if kind == "task" {
		old := obj(task["metadata"])
		task = clone(v)
		meta := obj(task["metadata"])
		if meta == nil {
			meta = Object{}
		}
		meta["owner"] = c.Principal.ID
		for k, val := range old {
			if k == "owner" || !has(meta, k) {
				meta[k] = val
			}
		}
		task["metadata"] = meta
	} else if task == nil {
		return nil
	} else if kind == "status-update" {
		task["status"] = v["status"]
	} else {
		task["artifacts"] = append(list(task["artifacts"]), v["artifact"])
	}
	return s.store.Set(c, task)
}

type cancelKey struct{}

func (s *AgentServer) task(c *Call, params Object, cancel bool) (Object, error) {
	id := str(params["id"])
	if id == "" {
		return nil, &RequestError{-32602, "Invalid params: id is required"}
	}
	task, err := s.store.Get(c, id)
	if err != nil {
		return nil, err
	}
	if task != nil && !s.owns(task, c.Principal) {
		return nil, missingTask(id)
	}
	custom := s.opts.OnGetTask
	if cancel {
		custom = s.opts.OnCancelTask
	}
	if custom != nil {
		v, err := custom(c, params)
		if err != nil {
			return nil, err
		}
		if v != nil {
			if !s.owns(v, c.Principal) && !(s.opts.TaskOwner == nil && task != nil && str(v["id"]) == id && !has(obj(v["metadata"]), "owner")) {
				return nil, missingTask(id)
			}
			if cancel {
				s.mu.Lock()
				s.stop(id)
				s.mu.Unlock()
			}
			return v, nil
		}
	}
	if task == nil {
		return nil, missingTask(id)
	}
	if cancel {
		s.mu.Lock()
		defer s.mu.Unlock()
		task, err = s.store.Get(c, id)
		if err != nil {
			return nil, err
		}
		if task == nil || !s.owns(task, c.Principal) {
			return nil, missingTask(id)
		}
		status := obj(task["status"])
		if status == nil {
			return nil, missingTask(id)
		}
		if slices.Contains([]string{"completed", "canceled", "failed", "rejected"}, str(status["state"])) {
			return nil, &RequestError{-32002, "Task cannot be canceled"}
		}
		s.stop(id)
		status["state"] = "canceled"
		status["timestamp"] = time.Now().UTC().Format(time.RFC3339Nano)
		if err = s.store.Set(c, task); err != nil {
			return nil, err
		}
	} else if n, ok := numeric(params["historyLength"]); ok {
		a := list(task["history"])
		if n <= 0 {
			delete(task, "history")
		} else if int(n) > 0 && int(n) < len(a) {
			task["history"] = a[len(a)-int(n):]
		}
	}
	return task, nil
}
func (s *AgentServer) stop(id string) {
	if other := s.active[id]; other != nil {
		if cancel, ok := other.Value(cancelKey{}).(context.CancelFunc); ok {
			cancel()
		}
	}
}

func (s *AgentServer) handle(w http.ResponseWriter, r *http.Request, p Principal) {
	raw, err := decodeRequest(r)
	if err != nil {
		jsonResponse(w, 200, rpcError(nil, -32700, "Parse error"))
		return
	}
	b := obj(raw)
	id := rpcID(b)
	method := str(b["method"])
	params := obj(b["params"])
	reply := func(v Object) { jsonResponse(w, 200, v) }
	if method == "" || b["jsonrpc"] != "2.0" {
		reply(rpcError(id, -32600, "Invalid Request"))
		return
	}
	modern := a2aModern(r)
	if modern {
		if alias := map[string]string{"SendMessage": "message/send", "SendStreamingMessage": "message/stream", "GetTask": "tasks/get", "CancelTask": "tasks/cancel"}[method]; alias != "" {
			method = alias
		}
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	c := &Call{Context: context.WithValue(ctx, cancelKey{}, cancel), Gateway: s.g, Request: r.WithContext(ctx), ID: id, Principal: p}
	failure := func(err error) Object {
		var public *RequestError
		if errors.As(err, &public) {
			return rpcError(id, public.Code, public.Message)
		}
		return rpcError(id, -32603, s.g.message(err, "Internal error"))
	}
	if method == "tasks/get" || method == "tasks/cancel" {
		task, err := s.task(c, params, method == "tasks/cancel")
		if err != nil {
			reply(failure(err))
			return
		}
		if modern {
			task = toModern(task)
		}
		reply(rpcSuccess(id, task))
		return
	}
	if method != "message/send" && method != "message/stream" {
		reply(rpcError(id, -32601, "Method not found: "+method))
		return
	}
	stream := method == "message/stream"
	if s.opts.OnMessage == nil && !(stream && s.opts.Stream != nil) {
		reply(rpcError(id, -32004, "Method not supported: "+method))
		return
	}
	if !p.Has(s.opts.Scopes...) {
		reply(rpcError(id, -32600, "Insufficient scope for "+method))
		return
	}
	msg := obj(params["message"])
	if list(msg["parts"]) == nil {
		reply(rpcError(id, -32602, "Invalid params: message.parts is required"))
		return
	}
	if has(params, "configuration") && !(modern && params["configuration"] == nil) {
		config := obj(params["configuration"])
		if config == nil {
			reply(rpcError(id, -32602, "Invalid configuration"))
			return
		}
		if modes, ok := config["acceptedOutputModes"]; ok && !(modern && modes == nil) {
			if list(modes) == nil {
				reply(rpcError(id, -32602, "Invalid output modes"))
				return
			}
			for _, mode := range list(modes) {
				if strings.TrimSpace(str(mode)) == "" {
					reply(rpcError(id, -32602, "Invalid output mode"))
					return
				}
			}
			c.AcceptedOutputModes = asStrings(modes)
		}
	}
	if modern {
		msg = fromModern(msg)
	}
	if tid := str(msg["taskId"]); tid != "" {
		task, e := s.store.Get(c, tid)
		if e != nil {
			reply(failure(e))
			return
		}
		if task != nil && !s.owns(task, p) {
			reply(failure(missingTask(tid)))
			return
		}
		s.mu.Lock()
		s.active[tid] = c
		s.mu.Unlock()
		defer func() {
			s.mu.Lock()
			if s.active[tid] == c {
				delete(s.active, tid)
			}
			s.mu.Unlock()
		}()
	}
	emit := func(event Object) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := s.persist(c, event); err != nil {
			return err
		}
		if modern {
			event = eventV1(event)
		}
		payload := rpcSuccess(id, event)
		if stream {
			streamHeaders(w.Header())
			return writeFlush(w, frame(payload))
		}
		reply(payload)
		return nil
	}
	if stream && s.opts.Stream != nil {
		streamHeaders(w.Header())
		if err := s.opts.Stream(c, msg, emit); err != nil && ctx.Err() == nil {
			_, _ = w.Write(frame(failure(err)))
		}
		return
	}
	v, err := safeInvoke(s.opts.OnMessage, c, msg)
	if err != nil {
		reply(failure(err))
		return
	}
	if err = emit(v); err != nil {
		reply(failure(err))
		return
	}
	s.g.emit(Object{"type": "a2a_message", "agent": p.Name, "ok": true})
}

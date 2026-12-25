package gateway

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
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
	g         *Gateway
	opts      AgentOptions
	store     TaskStore
	delegated bool
	mu        sync.Mutex
	active    map[string]map[*agentRun]struct{}
	locks     map[string]*taskLock
}

func newAgent(g *Gateway) *AgentServer {
	store := g.opts.A2A.Store
	if store == nil {
		store = &MemoryTaskStore{}
	}
	return &AgentServer{g: g, opts: g.opts.A2A, store: store, active: map[string]map[*agentRun]struct{}{}, locks: map[string]*taskLock{}}
}
func a2aMajor(r *http.Request) string {
	version := strings.TrimSpace(r.Header.Get("A2A-Version"))
	if version == "" {
		return "0"
	}
	major, _, _ := strings.Cut(version, ".")
	return major
}
func a2aModern(r *http.Request) bool { return a2aMajor(r) == "1" }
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
		card["supportedInterfaces"] = []Object{{"url": href, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}, {"url": href, "protocolBinding": "JSONRPC", "protocolVersion": "0.3"}}
	} else {
		card["url"] = href
		card["protocolVersion"] = "0.3.0"
	}
	if len(g.keys) > 0 {
		if modern {
			card["securitySchemes"] = Object{
				"apiKey": Object{"apiKeySecurityScheme": Object{"name": "X-API-Key", "location": "header"}},
				"bearer": Object{"httpAuthSecurityScheme": Object{"scheme": "bearer"}},
			}
			card[security] = []Object{
				{"schemes": Object{"apiKey": Object{"list": []string{}}}},
				{"schemes": Object{"bearer": Object{"list": []string{}}}},
			}
		} else {
			card["securitySchemes"] = Object{"apiKey": key, "bearer": Object{"type": "http", "scheme": "bearer"}}
			card[security] = []Object{{"apiKey": []string{}}, {"bearer": []string{}}}
		}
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
		q := Object{}
		switch {
		case p["text"] != nil:
			q["kind"], q["text"] = "text", p["text"]
		case p["data"] != nil:
			q["kind"], q["data"] = "data", p["data"]
		case p["url"] != nil || p["raw"] != nil:
			file := Object{}
			if p["url"] != nil {
				file["uri"] = p["url"]
			} else {
				file["bytes"] = p["raw"]
			}
			put(file, "name", str(p["filename"]))
			put(file, "mimeType", str(p["mediaType"]))
			q["kind"], q["file"] = "file", file
		default:
			continue
		}
		if p["metadata"] != nil {
			q["metadata"] = p["metadata"]
		}
		parts[i] = q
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
		q := Object{}
		switch key := str(p["kind"]); key {
		case "text", "data":
			q[key] = p[key]
		case "file":
			file := obj(p["file"])
			if file["uri"] != nil {
				q["url"] = file["uri"]
			} else if file["bytes"] != nil {
				q["raw"] = file["bytes"]
			}
			put(q, "filename", str(file["name"]))
			put(q, "mediaType", str(file["mimeType"]))
		default:
			continue
		}
		if p["metadata"] != nil {
			q["metadata"] = p["metadata"]
		}
		parts[i] = q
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
	if major := a2aMajor(r); major != "0" && major != "1" {
		reply(rpcError(id, -32009, "Unsupported A2A version"))
		return
	}
	modern := a2aModern(r)
	if modern {
		if alias := map[string]string{"SendMessage": "message/send", "SendStreamingMessage": "message/stream", "GetTask": "tasks/get", "CancelTask": "tasks/cancel"}[method]; alias != "" {
			method = alias
		}
	}
	c := &Call{Context: r.Context(), Gateway: s.g, Request: r, ID: id, Principal: p}
	failure := func(err error) Object {
		var public *RequestError
		if errors.As(err, &public) {
			return rpcError(id, public.Code, public.Message)
		}
		return rpcError(id, -32603, s.g.message(err, "Internal error", method))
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
	msg := obj(params["message"])
	if !s.delegated && strings.HasPrefix(str(msg["taskId"]), fedTask) {
		reply(failure(missingTask()))
		return
	}
	if s.opts.OnMessage == nil && !(stream && s.opts.Stream != nil) {
		reply(rpcError(id, -32004, "Method not supported: "+method))
		return
	}
	if !p.Has(s.opts.Scopes...) {
		reply(rpcError(id, -32600, "Insufficient scope for "+method))
		return
	}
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
	if msg["taskId"] != nil && str(msg["taskId"]) == "" {
		reply(failure(missingTask()))
		return
	}
	// A transport disconnect stops writes. The durable task continues until
	// explicitly canceled, even when a client intends to poll for the result.
	ctx, cancel := context.WithCancelCause(context.WithoutCancel(r.Context()))
	c.Context, c.Request = ctx, r.WithContext(ctx)
	run := &agentRun{ctx: ctx, cancel: cancel, caller: p}
	defer s.finish(run)
	if tid := str(msg["taskId"]); tid != "" {
		s.track(run, tid)
		task, e := s.task(c, Object{"id": tid}, false)
		if e != nil {
			reply(failure(e))
			return
		}
		if terminalTask(task) {
			reply(rpcError(id, -32004, "Task is already terminal"))
			return
		}
	}
	s.respond(w, r, c, msg, obj(params["configuration"]), run, stream, modern, failure)
}

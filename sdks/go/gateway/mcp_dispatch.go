package gateway

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"maps"
	"math"
	"net/http"
	"strings"
	"time"
)

type mcpRequest struct {
	id       any
	method   string
	params   Object
	session  string
	modern   bool
	progress bool
}

func (m *MCPServer) dispatch(r *http.Request, w http.ResponseWriter, p Principal, sid string, body Object, modern, progress bool) (response Object) {
	id := rpcID(body)
	method, isMethod := body["method"].(string)
	params := obj(body["params"])
	pending := false
	if counter := m.g.opts.MCPAnalytics; counter != nil && countableID(id) && body["jsonrpc"] == "2.0" {
		defer func() { counter.observe(r, method, modern, response, pending) }()
	}

	// Registration and cancellation must use the same key. A supplied
	// session header has no meaning for stateless calls.
	if modern {
		sid = ""
	}
	if method == "notifications/cancelled" {
		m.cancelRequest(p.ID, sid, params["requestId"])
		return nil
	}
	notification := isMethod && !has(body, "id")
	clientReply := !isMethod && body["jsonrpc"] == "2.0" && has(body, "error", "result")
	if notification || clientReply {
		return nil
	}
	if !isMethod || body["jsonrpc"] != "2.0" {
		return rpcError(id, -32600, "Invalid Request")
	}

	msg := mcpRequest{id: id, method: method, params: params, session: sid, modern: modern, progress: progress}
	g := m.g
	switch method {
	case "initialize":
		if !modern {
			key, negotiated := m.start(p, str(params["protocolVersion"]))
			if key == "" {
				return rpcError(id, -32000, "Maximum active sessions reached")
			}
			w.Header().Set("Mcp-Session-Id", key)
			return rpcSuccess(id, Object{
				"protocolVersion": negotiated,
				"serverInfo":      g.info,
				"instructions":    g.instructions(),
				"capabilities":    g.capabilities(),
			})
		}
	case "ping":
		if !modern {
			return rpcSuccess(id, Object{})
		}
	case "server/discover":
		if modern {
			return m.reply(w, msg, Object{
				"supportedVersions": g.versions,
				"instructions":      g.instructions(),
				"capabilities":      g.capabilities(),
			})
		}
	case "tools/list", "resources/list", "prompts/list":
		kind, _, _ := strings.Cut(method, "/")
		return m.reply(w, msg, Object{kind: g.Visible(kind, p)})
	case "tools/call", "resources/read", "prompts/get":
		response, pending = m.invokeEntry(r, w, p, msg)
		return response
	}
	return rpcError(id, -32601, "Method not found: "+method)
}

func (m *MCPServer) cancelRequest(owner, session string, requestID any) {
	id := rpcID(Object{"id": requestID})
	if id == nil {
		return
	}
	// Reused IDs are ambiguous. Never cancel a different invocation, and
	// release the registry lock before notifying the handler.
	var cancel context.CancelFunc
	m.mu.Lock()
	if group := m.active[activeKey{owner, session, id}]; len(group) == 1 {
		for _, fn := range group {
			cancel = fn
		}
	}
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// reply adds negotiated metadata to a request-owned result. Legacy replies
// and JSON-RPC errors do not carry the modern cache or server fields.
func (m *MCPServer) reply(w http.ResponseWriter, msg mcpRequest, value Object) Object {
	if !msg.modern {
		return rpcSuccess(msg.id, value)
	}
	if !has(value, "resultType") {
		value["resultType"] = "complete"
	}
	meta := obj(value["_meta"])
	if meta == nil {
		meta = Object{}
	}
	meta[infoKey] = m.g.info
	value["_meta"] = meta
	switch msg.method {
	case "server/discover":
		value["ttlMs"] = 3600000
		value["cacheScope"] = "public"
	case "tools/list", "resources/list", "prompts/list", "resources/read":
		value["ttlMs"] = 60000
		value["cacheScope"] = "private"
		w.Header().Set("Cache-Control", "private, no-store")
		vary(w.Header(), "Authorization, X-API-Key")
	}
	return rpcSuccess(msg.id, value)
}

// pending is true only for a notice from the approval service. Application
// data can have the same shape and must not be counted as an approval.
func (m *MCPServer) invokeEntry(r *http.Request, w http.ResponseWriter, p Principal, msg mcpRequest) (response Object, pending bool) {
	kind, _, _ := strings.Cut(msg.method, "/")
	field := "name"
	if kind == "resources" {
		field = "uri"
	}
	name := str(msg.params[field])
	e, _ := m.g.entries[kind].Get(name)
	// Resolve access before inspecting arguments, including prompt parameters.
	if e == nil || !p.Has(e.scopes...) {
		if e != nil && kind == "tools" {
			m.g.emit(Object{"type": "tool_call", "tool": name, "agent": p.Name, "ok": false})
		}
		return rpcError(msg.id, -32602, "Unknown "+strings.TrimSuffix(kind, "s")+": "+name), false
	}
	meta := obj(msg.params["_meta"])
	call := &Call{
		Context: r.Context(), Gateway: m.g, Principal: p, Request: r,
		ID: msg.id, Meta: meta, Capabilities: obj(meta[capsKey]),
		Progress: func(float64, float64, string) {},
	}
	args := obj(msg.params["arguments"])
	if msg.params["arguments"] == nil {
		args = Object{}
	}
	if kind == "tools" {
		call.Tool = name
		return m.callTool(w, msg, call, e, args)
	}
	if kind == "prompts" {
		if args == nil {
			return rpcError(msg.id, -32602, "Expected prompt arguments object"), false
		}
		for _, item := range list(e.info["arguments"]) {
			arg := obj(item)
			key := str(arg["name"])
			if arg["required"] == true && args[key] == nil {
				return rpcError(msg.id, -32602, "Missing required argument for "+name+": "+key), false
			}
		}
	}
	v, err := safeInvoke(e.handle, call, args)
	if err != nil {
		return rpcError(msg.id, -32603, m.g.message(err, "Internal error", name)), false
	}
	// Resource and prompt handlers may return cached maps, including _meta.
	wire := clone(v)
	if wire == nil {
		return rpcError(msg.id, -32603, "Internal error"), false
	}
	return m.reply(w, msg, wire), false
}

func argumentKind(v any) string {
	switch v := v.(type) {
	case []any:
		return "array"
	case bool:
		return "boolean"
	case string:
		return "string"
	case float64:
		if math.Trunc(v) == v {
			return "integer"
		}
	}
	return "number"
}

func (m *MCPServer) callTool(w http.ResponseWriter, msg mcpRequest, call *Call, e *entry, args Object) (response Object, pending bool) {
	name, agent := call.Tool, call.Principal.Name
	if args == nil {
		kind := argumentKind(msg.params["arguments"])
		return rpcError(msg.id, -32602, "Invalid arguments for "+name+": $: expected object, got "+kind), false
	}
	compact := false
	if mode, hasMode := args["responseMode"]; e.project != nil && hasMode {
		if mode != "full" && mode != "compact" {
			return rpcError(msg.id, -32602, `responseMode must be "full" or "compact".`), false
		}
		compact = mode == "compact"
		delete(args, "responseMode")
	}

	stop := m.track(call, msg.session)
	defer stop()
	ready := m.prepare(call, e, args, msg.params, msg.modern)
	var value Object
	switch {
	case call.Err() != nil:
		// Cancellation wins over a concurrent preparation result.
	case ready.problem != nil:
		return ready.problem, false
	case ready.notice != nil:
		value = ready.notice
		if m.g.opts.MCPAnalytics != nil {
			pending = obj(obj(value["structuredContent"])["approval"])["status"] == "pending"
		}
	default:
		value = m.execute(call, w, e, ready.args, msg.progress, compact)
	}
	if value == nil {
		m.g.emit(Object{"type": "tool_call", "tool": name, "agent": agent, "ok": false, "cancelled": true})
		return nil, false
	}
	ok := value["isError"] != true && !has(value, "error")
	m.g.emit(Object{"type": "tool_call", "tool": name, "agent": agent, "ok": ok})
	if err := obj(value["error"]); err != nil {
		return Object{"jsonrpc": "2.0", "id": msg.id, "error": err}, pending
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
	return m.reply(w, msg, value), pending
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
	stale := func() bool {
		current, _ := g.entries["tools"].Get(e.key)
		return current != e || c.Err() != nil
	}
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
	return g.toolResult(e, v, small)
}

// Validate the full handler result before projecting it. A compact response
// must satisfy its own schema as well.
func (g *Gateway) toolResult(e *entry, v Object, small bool) Object {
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

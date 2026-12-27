// Package contract tests read-only behavior across MCP, WebMCP and A2A.
// Adapters own I/O, deadlines and browser automation. Use isolated fixtures.
package contract

import (
	"context"
	"encoding/json"
	"math"
	"reflect"
	"strings"

	"github.com/google/uuid"
)

// Object is a JSON object. Use safe integers for portable monetary amounts.
type Object = map[string]any

// Request is a POST to an application-relative path.
type Request struct {
	Path    string
	Headers map[string]string
	Body    Object
}

// Response contains the HTTP status and decoded JSON-RPC envelope.
type Response struct {
	Status int
	Body   Object
}

// Outcome carries either application data or a confirmed tool error.
// Return transport and browser execution failures as Go errors instead.
type Outcome struct {
	Data      Object
	ToolError string
}

// Options describes one scenario. Observe, Exchange and WebMCP are required.
// Project defaults to the entire data object. A tool error requires a projection.
type Options struct {
	Tool            string
	Input, Expected Object
	Observe         func(context.Context) (Object, error)
	Exchange        func(context.Context, Request) (Response, error)
	WebMCP          func(context.Context, string, Object) (Outcome, error)
	Project         func(Outcome) (Object, error)
}

// Failure reports fixed labels only, never data, arguments or adapter errors.
type Failure struct{ Protocol, Stage string }

func (e *Failure) Error() string { return "Read-only contract failed: " + e.Protocol + "/" + e.Stage }

func text(v any) bool               { s, ok := v.(string); return ok && strings.TrimSpace(s) != "" }
func obj(v any) Object              { o, _ := v.(Object); return o }
func has(v Object, key string) bool { _, ok := v[key]; return ok }

func portable(v any) bool {
	switch x := v.(type) {
	case float64:
		return math.Trunc(x) != x || math.Abs(x) <= 9007199254740991
	case []any:
		for _, item := range x {
			if !portable(item) {
				return false
			}
		}
	case Object:
		for _, item := range x {
			if !portable(item) {
				return false
			}
		}
	}
	return true
}

// Detach nested state immediately, including when a fixture reuses one map.
func clone(v Object) Object {
	if v == nil {
		return nil
	}
	raw, err := json.Marshal(v)
	var out Object
	if err != nil || json.Unmarshal(raw, &out) != nil || !portable(out) {
		return nil
	}
	return out
}

func request(name string, input Object, mcp bool, id string) Request {
	headers := map[string]string{"Content-Type": "application/json", "Accept": "application/json"}
	var path, method string
	var params Object
	if mcp {
		path, method = "/mcp", "tools/call"
		headers["Accept"] += ", text/event-stream"
		params = Object{"name": name, "arguments": input}
	} else {
		path, method = "/a2a", "SendMessage"
		headers["A2A-Version"] = "1.0"
		params = Object{
			"message":       Object{"messageId": uuid.NewString(), "role": "ROLE_USER", "parts": []any{Object{"data": input}}},
			"configuration": Object{"acceptedOutputModes": []any{"application/json"}},
		}
	}
	return Request{path, headers, Object{"jsonrpc": "2.0", "id": id, "method": method, "params": params}}
}

func decode(reply Response, id string, mcp bool) Outcome {
	body := clone(reply.Body)
	if reply.Status != 200 || body["id"] != id || body["jsonrpc"] != "2.0" || has(body, "error") {
		return Outcome{}
	}
	result := obj(body["result"])
	if mcp {
		parts, ok := result["content"].([]any)
		if !ok {
			return Outcome{}
		}
		if result["isError"] == true {
			if len(parts) == 0 || has(result, "structuredContent") {
				return Outcome{}
			}
			first := obj(parts[0])
			if first["type"] != "text" || !text(first["text"]) {
				return Outcome{}
			}
			return Outcome{ToolError: first["text"].(string)}
		}
		if has(result, "isError") && result["isError"] != false {
			return Outcome{}
		}
		return Outcome{Data: obj(result["structuredContent"])}
	}
	message := obj(result["message"])
	parts, _ := message["parts"].([]any)
	if has(result, "task") || message["role"] != "ROLE_AGENT" || !text(message["messageId"]) || len(parts) != 1 {
		return Outcome{}
	}
	part := obj(parts[0])
	if has(part, "text") || has(part, "raw") || has(part, "url") {
		return Outcome{}
	}
	return Outcome{Data: obj(part["data"])}
}

// RunReadOnly runs each route once in order and returns the three passing names.
// It compares state before and after even on a failed invocation, and stops on
// the first failure. It cannot roll back side effects or sandbox a callback.
func RunReadOnly(ctx context.Context, test Options) ([]string, error) {
	input, expected := clone(test.Input), clone(test.Expected)
	if !text(test.Tool) || input == nil || len(expected) == 0 || test.Exchange == nil || test.WebMCP == nil || test.Observe == nil {
		return nil, &Failure{"setup", "setup"}
	}
	var baseline Object
	var passed []string
	for _, route := range []string{"mcp", "webmcp", "a2a"} {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		state, err := test.Observe(ctx)
		before := clone(state)
		if err != nil || len(before) == 0 {
			return nil, &Failure{route, "before"}
		}
		if baseline == nil {
			baseline = before
		}
		if !reflect.DeepEqual(baseline, before) {
			return nil, &Failure{route, "state"}
		}
		id := uuid.NewString()
		var result Outcome
		var reply Response
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if route == "webmcp" {
			result, err = test.WebMCP(ctx, test.Tool, clone(input))
		} else {
			reply, err = test.Exchange(ctx, request(test.Tool, clone(input), route == "mcp", id))
		}
		state, observeErr := test.Observe(ctx)
		after := clone(state)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if observeErr != nil || len(after) == 0 {
			return nil, &Failure{route, "after"}
		}
		if !reflect.DeepEqual(before, after) {
			return nil, &Failure{route, "state"}
		}
		if err != nil {
			return nil, &Failure{route, "invoke"}
		}
		if route != "webmcp" {
			result = decode(reply, id, route == "mcp")
		}
		if result.Data != nil {
			result.Data = clone(result.Data)
			if result.Data == nil || result.ToolError != "" {
				return nil, &Failure{route, "response"}
			}
		} else if !text(result.ToolError) {
			return nil, &Failure{route, "response"}
		}
		actual := result.Data
		if test.Project != nil {
			actual, err = test.Project(result)
		}
		actual = clone(actual)
		if err != nil || len(actual) == 0 {
			return nil, &Failure{route, "project"}
		}
		if !reflect.DeepEqual(actual, expected) {
			return nil, &Failure{route, "expect"}
		}
		passed = append(passed, route)
	}
	return passed, nil
}

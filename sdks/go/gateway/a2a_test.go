package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

var agentAlice = Principal{ID: "local:alice", Name: "Alice", Tenant: "east"}

func localAgent(t *testing.T, opts AgentOptions, onEvent func(Object)) *AgentServer {
	t.Helper()
	g, err := New(Options{Name: "Local", URL: "https://local.test", A2A: opts, Keys: []APIKey{{Key: "fixture"}}, OnEvent: onEvent})
	if err != nil {
		t.Fatal(err)
	}
	return g.Agent
}
func agentRequest(ctx context.Context, s *AgentServer, p Principal, verb string, params Object, version string) string {
	body := jsonBytes(Object{"id": "1", "jsonrpc": "2.0", "method": verb, "params": params})
	r := httptest.NewRequestWithContext(ctx, "POST", "https://local.test/a2a", bytes.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	if version != "" {
		r.Header.Set("A2A-Version", version)
	}
	w := httptest.NewRecorder()
	s.handle(w, r, p)
	return w.Body.String()
}
func agentResult(t *testing.T, raw string) Object {
	t.Helper()
	var doc Object
	if err := json.Unmarshal([]byte(raw), &doc); err != nil || doc["error"] != nil || doc["result"] == nil {
		t.Fatal(raw)
	}
	return obj(doc["result"])
}
func agentMsg(id string) Object {
	msg := Object{"role": "user", "parts": []Object{{"kind": "text", "text": "local"}}}
	put(msg, "taskId", id)
	return Object{"message": msg}
}
func agentTask(id, state string) Object {
	return Object{"kind": "task", "id": id, "status": Object{"state": state}}
}

func TestAgentVersionsAndFileParts(t *testing.T) {
	msg := Object{"role": "ROLE_USER", "parts": []Object{
		{"text": nil, "data": nil, "url": nil, "raw": "AQI=", "filename": "a.bin", "mediaType": "application/octet-stream", "metadata": Object{"x": true}},
		{"text": nil, "data": Object{"n": 1}, "metadata": Object{"x": true}},
		{"text": "sample", "metadata": Object{"x": true}},
		{"url": "https://local.test/image", "filename": "a.png", "mediaType": "image/png"},
	}}
	before := jsonBytes(msg)
	legacy := fromModern(msg)
	first := obj(list(legacy["parts"])[0])
	if file := obj(first["file"]); file["bytes"] != "AQI=" || file["mimeType"] != "application/octet-stream" || file["name"] != "a.bin" {
		t.Fatal(first)
	}
	if obj(list(legacy["parts"])[1])["kind"] != "data" {
		t.Fatal(legacy)
	}
	modern := toModern(legacy)
	parts := list(modern["parts"])
	for _, p := range parts[:3] {
		if obj(obj(p)["metadata"])["x"] != true {
			t.Fatal(p)
		}
	}
	if obj(parts[3])["filename"] != "a.png" || obj(parts[3])["mediaType"] != "image/png" || !bytes.Equal(before, jsonBytes(msg)) {
		t.Fatal(modern)
	}
	var count int
	s := localAgent(t, AgentOptions{OnMessage: func(*Call, Object) (Object, error) {
		count++
		task := agentTask(fmt.Sprint(count), "working")
		task["history"] = []Object{{"role": "user"}, {"role": "agent"}}
		return task, nil
	}}, nil)
	card := clone(s.Card(true))
	schemes := obj(card["securitySchemes"])
	if obj(obj(schemes["apiKey"])["apiKeySecurityScheme"])["location"] != "header" || obj(obj(schemes["bearer"])["httpAuthSecurityScheme"])["scheme"] != "bearer" {
		t.Fatal(card)
	}
	if list(obj(obj(obj(list(card["securityRequirements"])[0])["schemes"])["apiKey"])["list"]) == nil {
		t.Fatal(card)
	}
	if obj(obj(s.Card(false)["securitySchemes"])["apiKey"])["type"] != "apiKey" {
		t.Fatal("legacy card changed")
	}
	for _, version := range []string{"2.0", "99"} {
		raw := agentRequest(t.Context(), s, agentAlice, "message/send", agentMsg(""), version)
		if !strings.Contains(raw, `"code":-32009`) || count != 0 {
			t.Fatal(raw)
		}
	}
	for _, version := range []string{"0.3", "1", "1.1"} {
		for n := range 2 {
			params := agentMsg("")
			params["configuration"] = Object{"historyLength": n}
			reply := agentResult(t, agentRequest(t.Context(), s, agentAlice, "message/send", params, version))
			if version != "0.3" {
				reply = obj(reply["task"])
			}
			if len(list(reply["history"])) != n {
				t.Fatal(version, reply)
			}
			full := agentResult(t, agentRequest(t.Context(), s, agentAlice, "tasks/get", Object{"id": reply["id"]}, ""))
			if len(list(full["history"])) != 2 {
				t.Fatal("trim changed stored history")
			}
		}
	}
}

func TestAgentConcurrentStreamFenceAndAudit(t *testing.T) {
	var writes atomic.Int32
	var late func(Object) error
	s := localAgent(t, AgentOptions{Stream: func(c *Call, m Object, emit func(Object) error) error {
		late = emit
		var wg sync.WaitGroup
		for i := range 40 {
			wg.Go(func() {
				if err := emit(Object{"kind": "message", "index": i}); err != nil {
					t.Error(err)
				}
			})
		}
		wg.Wait()
		return nil
	}}, func(v Object) {
		if v["type"] == "a2a_message" && v["ok"] == true {
			writes.Add(1)
		}
	})
	raw := agentRequest(t.Context(), s, agentAlice, "message/stream", agentMsg(""), "")
	if writes.Load() != 1 {
		t.Fatal("missing audit")
	}
	if strings.Count(raw, `"result":`) != 40 {
		t.Fatal(raw)
	}
	for _, line := range strings.Split(raw, "\n") {
		if strings.HasPrefix(line, "data:") && !json.Valid([]byte(strings.TrimPrefix(line, "data:"))) {
			t.Fatal(line)
		}
	}
	if !errors.Is(late(agentTask("late", "working")), context.Canceled) {
		t.Fatal("late emit accepted")
	}
	if task, _ := s.store.Get(t.Context(), "late"); task != nil {
		t.Fatal("late task persisted")
	}
	s = localAgent(t, AgentOptions{Stream: func(*Call, Object, func(Object) error) error { panic("private detail") }}, nil)
	raw = agentRequest(t.Context(), s, agentAlice, "message/stream", agentMsg(""), "")
	if !strings.Contains(raw, `"code":-32603`) || strings.Contains(raw, "private detail") {
		t.Fatal(raw)
	}
}

func TestAgentTaskLifecycle(t *testing.T) {
	inner := state.NewMemoryStore()
	defer inner.Dispose()
	store := StateTaskStore{Store: inner, TTL: time.Hour}
	for _, distributed := range []bool{false, true} {
		t.Run(fmt.Sprintf("distributed-%t", distributed), func(t *testing.T) {
			id := t.Name()
			started := make(chan struct{}, 2)
			work := func(c *Call) {
				started <- struct{}{}
				select {
				case <-c.Done():
				case <-time.After(3 * time.Second):
					t.Error("cancel signal missing")
				}
			}
			opts := AgentOptions{Store: store,
				OnMessage: func(c *Call, m Object) (Object, error) { work(c); return nil, c.Err() },
				Stream: func(c *Call, m Object, emit func(Object) error) error {
					if err := emit(agentTask(id, "working")); err != nil {
						return err
					}
					work(c)
					return emit(Object{"kind": "status-update", "taskId": id, "status": Object{"state": "completed"}})
				},
			}
			a := localAgent(t, opts, nil)
			b := a
			if distributed {
				b = localAgent(t, opts, nil)
			}
			results := make(chan string, 2)
			for _, req := range []struct{ verb, id string }{{"message/stream", ""}, {"message/send", id}} {
				go func() { results <- agentRequest(t.Context(), a, agentAlice, req.verb, agentMsg(req.id), "") }()
				select {
				case <-started:
				case body := <-results:
					t.Fatal(body)
				case <-time.After(2 * time.Second):
					t.Fatal("task not running")
				}
			}
			for _, other := range []Principal{{ID: "local:bob"}, anonymous("")} {
				for _, verb := range []string{"tasks/get", "tasks/cancel"} {
					body := agentRequest(t.Context(), b, other, verb, Object{"id": id}, "")
					if !strings.Contains(body, `"code":-32001`) {
						t.Fatal("foreign task", body)
					}
				}
			}
			agentResult(t, agentRequest(t.Context(), b, agentAlice, "tasks/cancel", Object{"id": id}, ""))
			for range 2 {
				select {
				case raw := <-results:
					if !strings.Contains(raw, `"state":"canceled"`) || strings.Contains(raw, "completed") || strings.Contains(raw, "error") {
						t.Fatal(raw)
					}
				case <-time.After(3 * time.Second):
					t.Fatal("cancel not delivered")
				}
			}
			final := agentResult(t, agentRequest(t.Context(), b, agentAlice, "tasks/get", Object{"id": id}, ""))
			if taskState(final) != "canceled" {
				t.Fatal(final)
			}
			for task, code := range map[string]string{id: "-32004", "absent": "-32001"} {
				raw := agentRequest(t.Context(), a, agentAlice, "message/send", agentMsg(task), "")
				if !strings.Contains(raw, code) {
					t.Fatal(raw)
				}
			}
		})
	}
}
func TestAgentDisconnectStillRecordsTask(t *testing.T) {
	for _, verb := range []string{"message/send", "message/stream"} {
		t.Run(verb, func(t *testing.T) {
			ctx, disconnect := context.WithCancel(t.Context())
			defer disconnect()
			s := localAgent(t, AgentOptions{
				OnMessage: func(c *Call, _ Object) (Object, error) { disconnect(); return agentTask("one", "completed"), c.Err() },
				Stream: func(c *Call, _ Object, emit func(Object) error) error {
					if err := emit(agentTask("one", "working")); err != nil {
						return err
					}
					disconnect()
					return emit(Object{"kind": "status-update", "taskId": "one", "status": Object{"state": "completed"}})
				},
			}, nil)
			raw := agentRequest(ctx, s, agentAlice, verb, agentMsg(""), "")
			if strings.Contains(raw, "completed") {
				t.Fatal("wrote after disconnect")
			}
			task, err := s.store.Get(t.Context(), "one")
			if err != nil || taskState(task) != "completed" {
				t.Fatal(task, err)
			}
		})
	}
}

type agentTransport func(*http.Request) (*http.Response, error)

func (f agentTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestDelegatedAgentContinuation(t *testing.T) {
	store := state.NewMemoryStore()
	defer store.Dispose()
	var verbs atomic.Int32
	transport := agentTransport(func(r *http.Request) (*http.Response, error) {
		data := Object{"skills": []Object{{"id": "plan", "name": "Plan", "description": "local"}}}
		if r.Method == "POST" {
			verbs.Add(1)
			var req Object
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				return nil, err
			}
			task := Object{"id": "upstream", "status": Object{"state": "TASK_STATE_WORKING", "message": nil}, "contextId": nil, "history": nil, "artifacts": nil}
			result := task
			if req["method"] == "SendMessage" {
				result = Object{"message": nil, "task": task}
			}
			data = rpcSuccess(req["id"], result)
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(bytes.NewReader(jsonBytes(data)))}, nil
	})
	makeAgent := func() *AgentServer {
		g, err := NewFederatedGateway(t.Context(), Options{Name: "Local", URL: "https://local.test"}, FederationOptions{Store: store, A2A: []FederatedA2A{{
			FederationSource: FederationSource{Namespace: "delegate", URL: "https://Remote.Test", Transport: transport},
			Version:          "1.0", Public: true, Skills: []string{"plan"},
		}}})
		if err != nil {
			t.Fatal(err)
		}
		return g.Agent
	}
	a, b := makeAgent(), makeAgent()
	params := agentMsg("")
	obj(params["message"])["metadata"] = Object{fedSelect: "delegate__plan"}
	first := agentResult(t, agentRequest(t.Context(), a, agentAlice, "message/send", params, ""))
	if meta := obj(first["metadata"]); meta["owner"] != agentAlice.ID || meta["tenant"] != agentAlice.Tenant {
		t.Fatal("delegated task missing verified owner or tenant", first)
	}
	task := str(first["id"])
	stored, err := a.store.Get(t.Context(), task)
	if err != nil || obj(stored["metadata"])["tenant"] != agentAlice.Tenant {
		t.Fatal("stored task missing verified tenant", stored, err)
	}
	key := fedBindingKey(&Call{Gateway: a.g}, task)
	raw, err := store.Get(t.Context(), key)
	if err != nil || obj(raw)["endpoint"] != "https://remote.test/" {
		t.Fatal(raw, err)
	}
	obj(raw)["endpoint"] = "https://remote.test"
	if err := store.Set(t.Context(), key, raw, time.Hour); err != nil {
		t.Fatal(err)
	}
	foreign := agentAlice
	foreign.Tenant = "west"
	for _, caller := range []Principal{foreign, anonymous("")} {
		raw := agentRequest(t.Context(), b, caller, "message/send", agentMsg(task), "")
		if !strings.Contains(raw, "-32001") || verbs.Load() != 1 {
			t.Fatal(raw)
		}
	}
	continued := agentResult(t, agentRequest(t.Context(), b, agentAlice, "message/send", agentMsg(task), ""))
	if continued["id"] != task || obj(continued["metadata"])["owner"] != agentAlice.ID || obj(continued["metadata"])["tenant"] != agentAlice.Tenant {
		t.Fatal(continued)
	}
}

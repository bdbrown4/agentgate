package gateway

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"testing"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

func requireTaskError(t *testing.T, server *AgentServer, p Principal, method, id string, code int) {
	t.Helper()
	params := Object{"id": id}
	if method == "message/send" {
		params = agentMsg(id)
	}
	raw := agentRequest(t.Context(), server, p, method, params, "")
	var reply struct{ Error struct{ Code int } }
	if json.Unmarshal([]byte(raw), &reply) != nil || reply.Error.Code != code {
		t.Fatalf("%s expected %d, got %s", method, code, raw)
	}
}

func TestTaskAccessChecksScopeAndVerifiedTenant(t *testing.T) {
	alice := agentAlice
	alice.Scopes = []string{"talk"}
	store := &MemoryTaskStore{}
	s := localAgent(t, AgentOptions{Store: store, Scopes: []string{"talk"}, OnMessage: func(*Call, Object) (Object, error) {
		task := agentTask("private", "working")
		task["metadata"] = Object{"owner": "invalid", "tenant": "other"}
		return task, nil
	}}, nil)
	agentResult(t, agentRequest(t.Context(), s, alice, "message/send", agentMsg(""), ""))
	stored, err := store.Get(t.Context(), "private")
	if err != nil || obj(stored["metadata"])["tenant"] != alice.Tenant || obj(stored["metadata"])["owner"] != alice.ID {
		t.Fatal(stored, err)
	}
	otherTenant := alice
	otherTenant.Tenant = "other"
	for _, method := range []string{"tasks/get", "tasks/cancel"} {
		for _, caller := range []Principal{agentAlice, otherTenant, anonymous("")} {
			requireTaskError(t, s, caller, method, "private", -32001)
		}
	}
	requireTaskError(t, s, otherTenant, "message/send", "private", -32001)
	got := agentResult(t, agentRequest(t.Context(), s, alice, "tasks/get", Object{"id": "private"}, ""))
	if taskState(got) != "working" {
		t.Fatal(got)
	}
}

func TestTaskCancellationWithoutALocalSnapshotStillCommitsOnce(t *testing.T) {
	attempts := 0
	s := localAgent(t, AgentOptions{OnCancelTask: func(_ *Call, params Object) (Object, error) {
		attempts++
		row := agentTask(str(params["id"]), "canceled")
		row["metadata"] = Object{"owner": agentAlice.ID, "tenant": agentAlice.Tenant}
		return row, nil
	}}, nil)
	params := Object{"id": "local"}
	agentResult(t, agentRequest(t.Context(), s, agentAlice, "tasks/cancel", params, ""))
	requireTaskError(t, s, agentAlice, "tasks/cancel", "local", -32002)
	got := agentResult(t, agentRequest(t.Context(), s, agentAlice, "tasks/get", params, ""))
	if attempts != 1 || taskState(got) != "canceled" {
		t.Fatal(attempts, got)
	}
}

func TestTerminalDelegationRequiresAnActiveAuthorizedRoute(t *testing.T) {
	shared := state.NewMemoryStore()
	defer shared.Dispose()
	var methods []string
	transport := agentTransport(func(r *http.Request) (*http.Response, error) {
		data := Object{"skills": []Object{{"id": "plan", "name": "Plan", "description": "Fixture"}}}
		if r.Method == "POST" {
			var req Object
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				return nil, err
			}
			methods = append(methods, str(req["method"]))
			// A late stale read cannot reopen the saved terminal state.
			task := Object{"id": "upstream", "status": Object{"state": "TASK_STATE_WORKING"}, "metadata": Object{"owner": "upstream", "tenant": "other"}}
			result := task
			if req["method"] == "SendMessage" {
				task["status"] = Object{"state": "TASK_STATE_COMPLETED"}
				result = Object{"task": task}
			}
			data = rpcSuccess(req["id"], result)
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(bytes.NewReader(jsonBytes(data)))}, nil
	})
	source := FederatedA2A{FederationSource: FederationSource{Namespace: "peer", URL: "https://peer.test", Transport: transport}, Version: "1.0", Skills: []string{"plan"}, Scopes: []string{"talk"}}
	replica := func(upstream FederatedA2A, enabled bool) *AgentServer {
		options := Options{Name: "Local", URL: "https://local.test", Keys: []APIKey{{Key: "fixture"}}, A2A: AgentOptions{Store: StateTaskStore{Store: shared}}}
		fed := FederationOptions{Store: shared, Controls: FederationControls{Enabled: &enabled}}
		if upstream.URL != "" {
			fed.A2A = []FederatedA2A{upstream}
		}
		g, err := NewFederatedGateway(t.Context(), options, fed)
		if err != nil {
			t.Fatal(err)
		}
		return g.Agent
	}
	alice := agentAlice
	alice.Scopes = []string{"talk"}
	params := agentMsg("")
	obj(params["message"])["metadata"] = Object{fedSelect: "peer__plan"}
	original := agentResult(t, agentRequest(t.Context(), replica(source, true), alice, "message/send", params, ""))
	id := str(original["id"])
	if taskState(original) != "completed" || obj(original["metadata"])["tenant"] != alice.Tenant {
		t.Fatal(original)
	}
	moved, changed := source, source
	moved.URL += "/new"
	changed.Scopes = []string{"other"}
	for _, s := range []*AgentServer{replica(moved, true), replica(changed, true), replica(source, false), replica(FederatedA2A{}, true)} {
		for _, verb := range []string{"tasks/get", "tasks/cancel", "message/send"} {
			requireTaskError(t, s, alice, verb, id, -32001)
		}
	}
	s := replica(source, true)
	other := alice
	other.Tenant = "other"
	for _, verb := range []string{"tasks/get", "tasks/cancel", "message/send"} {
		requireTaskError(t, s, other, verb, id, -32001)
	}
	if !reflect.DeepEqual(methods, []string{"SendMessage"}) {
		t.Fatal(methods)
	}
	got := agentResult(t, agentRequest(t.Context(), s, alice, "tasks/get", Object{"id": id}, ""))
	if taskState(got) != "completed" {
		t.Fatal(got)
	}
	requireTaskError(t, s, alice, "tasks/cancel", id, -32002)
	requireTaskError(t, s, alice, "message/send", id, -32004)
	if !reflect.DeepEqual(methods, []string{"SendMessage", "GetTask", "GetTask", "GetTask"}) {
		t.Fatal(methods)
	}
}

package gateway

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

func taskEmitter(t testing.TB, s *AgentServer) func(Object) error {
	t.Helper()
	ctx, cancel := context.WithCancelCause(t.Context())
	run := &agentRun{ctx: ctx, cancel: cancel, caller: agentAlice}
	t.Cleanup(func() { s.finish(run) })
	call := &Call{Context: ctx, Principal: agentAlice}
	return func(event Object) error { _, err := s.persist(call, run, event); return err }
}
func artifactEvent(id, text string, appendParts bool) Object {
	return Object{"kind": "artifact-update", "taskId": "local", "append": appendParts,
		"artifact": Object{"artifactId": id, "parts": []Object{{"text": text, "kind": "text"}}}}
}
func TestAgentArtifactSnapshots(t *testing.T) {
	for _, shared := range []bool{false, true} {
		t.Run(fmt.Sprint("shared=", shared), func(t *testing.T) {
			var store TaskStore = &MemoryTaskStore{}
			if shared {
				inner := state.NewMemoryStore()
				defer inner.Dispose()
				store = StateTaskStore{Store: inner, TTL: time.Minute}
			}
			a := taskEmitter(t, localAgent(t, AgentOptions{Store: store}, nil))
			b := taskEmitter(t, localAgent(t, AgentOptions{Store: store}, nil))
			if err := a(agentTask("local", "working")); err != nil {
				t.Fatal(err)
			}
			for _, part := range []struct {
				text   string
				append bool
			}{{"prior", false}, {"Hello", false}, {" world", true}} {
				if err := a(artifactEvent("a", part.text, part.append)); err != nil {
					t.Fatal(err)
				}
			}
			row, err := store.Get(t.Context(), "local")
			if err != nil || len(list(row["artifacts"])) != 1 {
				t.Fatal(row, err)
			}
			parts := list(obj(list(row["artifacts"])[0])["parts"])
			if len(parts) != 2 || obj(parts[0])["text"] != "Hello" || obj(parts[1])["text"] != " world" {
				t.Fatal(parts)
			}
			obj(parts[0])["text"] = "mutated"
			row, err = store.Get(t.Context(), "local")
			if err != nil || obj(list(obj(list(row["artifacts"])[0])["parts"])[0])["text"] != "Hello" {
				t.Fatal("mutable snapshot")
			}
			var group sync.WaitGroup
			for index, emit := range []func(Object) error{a, b} {
				group.Go(func() {
					for j := range 40 {
						if err := emit(artifactEvent("a", fmt.Sprintf("%d-%d", index, j), true)); err != nil {
							t.Error(err)
							return
						}
					}
				})
			}
			group.Wait()
			row, err = store.Get(t.Context(), "local")
			parts = list(obj(list(row["artifacts"])[0])["parts"])
			if err != nil || len(parts) != 82 {
				t.Fatal("lost concurrent chunks", len(parts), err)
			}
			if err := a(agentTask("local", "completed")); err != nil {
				t.Fatal(err)
			}
			if err := b(agentTask("local", "working")); err != nil {
				t.Fatal(err)
			}
			row, err = store.Get(t.Context(), "local")
			if err != nil || taskState(row) != "completed" {
				t.Fatal("reopened task", row, err)
			}
		})
	}
}

type blockingTaskStore struct {
	store           MemoryTaskStore
	started, resume chan struct{}
}

func (s *blockingTaskStore) Set(ctx context.Context, task Object) error {
	if task["id"] == "slow" {
		close(s.started)
		<-s.resume
	}
	return s.store.Set(ctx, task)
}
func (s *blockingTaskStore) Get(ctx context.Context, id string) (Object, error) {
	return s.store.Get(ctx, id)
}
func TestAgentIndependentTaskUpdates(t *testing.T) {
	store := &blockingTaskStore{started: make(chan struct{}), resume: make(chan struct{})}
	server := localAgent(t, AgentOptions{Store: store}, nil)
	a, b := taskEmitter(t, server), taskEmitter(t, server)
	slow, fast := make(chan error, 1), make(chan error, 1)
	go func() { slow <- a(agentTask("slow", "working")) }()
	select {
	case <-store.started:
	case <-time.After(time.Second):
		t.Fatal("slow store call did not start")
	}
	go func() { fast <- b(agentTask("fast", "working")) }()
	select {
	case err := <-fast:
		if err != nil {
			t.Error(err)
		}
	case <-time.After(time.Second):
		t.Error("unrelated task waited on storage")
	}
	close(store.resume)
	if err := <-slow; err != nil {
		t.Fatal(err)
	}
}
func BenchmarkAgentArtifactAccumulation(b *testing.B) {
	server := &AgentServer{store: &MemoryTaskStore{}, active: map[string]map[*agentRun]struct{}{}}
	emit := taskEmitter(b, server)
	for b.Loop() {
		if err := emit(agentTask("local", "working")); err != nil {
			b.Fatal(err)
		}
		for j := range 2000 {
			if err := emit(artifactEvent("one", "data", j != 0)); err != nil {
				b.Fatal(err)
			}
		}
	}
}

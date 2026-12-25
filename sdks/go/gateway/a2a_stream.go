package gateway

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"slices"
	"sync"
	"time"
)

// A continuation and the stream which originally created its task can be
// running at once. Keep each controller until its own handler finishes.
type agentRun struct {
	ctx    context.Context
	cancel context.CancelCauseFunc
	caller Principal
	ids    map[string]struct{}
}
type canceledTask struct{ task Object }

func (*canceledTask) Error() string { return "task canceled" }

func (s *AgentServer) track(run *agentRun, id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := run.ids[id]; ok {
		return
	}
	if run.ids == nil {
		run.ids = make(map[string]struct{})
		// Another worker using a shared task store cannot signal this process
		// directly. Short calls finish before the first poll.
		if s.opts.Store != nil {
			go s.watch(run)
		}
	}
	run.ids[id] = struct{}{}
	if s.active[id] == nil {
		s.active[id] = make(map[*agentRun]struct{})
	}
	s.active[id][run] = struct{}{}
}

func (s *AgentServer) watch(run *agentRun) {
	// A failing custom store or owner hook must not take down the process.
	defer func() {
		if recover() != nil {
			run.cancel(errors.New("task cancellation check failed"))
		}
	}()
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-run.ctx.Done():
			return
		case <-ticker.C:
			s.mu.Lock()
			ids := slices.Collect(maps.Keys(run.ids))
			s.mu.Unlock()
			for _, id := range ids {
				task, err := s.store.Get(run.ctx, id)
				if err == nil && taskState(task) == "canceled" && s.owns(task, run.caller) {
					run.cancel(&canceledTask{task})
					return
				}
			}
		}
	}
}

func (s *AgentServer) stop(id string, task Object) {
	s.mu.Lock()
	calls := slices.Collect(maps.Keys(s.active[id]))
	s.mu.Unlock()
	for _, other := range calls {
		if s.owns(task, other.caller) {
			other.cancel(&canceledTask{task})
		}
	}
}
func (s *AgentServer) finish(run *agentRun) {
	run.cancel(nil)
	s.mu.Lock()
	defer s.mu.Unlock()
	for id := range run.ids {
		delete(s.active[id], run)
		if len(s.active[id]) == 0 {
			delete(s.active, id)
		}
	}
}

func (s *AgentServer) respond(w http.ResponseWriter, r *http.Request, c *Call, msg, config Object, run *agentRun, stream, modern bool, failure func(error) Object) {
	if stream {
		streamHeaders(w.Header())
	}
	var mu sync.Mutex
	finished, disconnected, sent := false, false, false
	var emitErr error

	send := func(payload Object) {
		if disconnected || sent && !stream || r.Context().Err() != nil {
			return
		}
		sent = true
		if stream {
			// A failed write closes only this transport. Keep accepting task
			// updates, including a final state a reconnecting client can poll.
			disconnected = writeFlush(w, frame(payload)) != nil
		} else {
			jsonResponse(w, http.StatusOK, payload)
		}
	}
	success := func(event Object) {
		if event["kind"] == "task" {
			event = trimmedTask(event, config)
		}
		if modern {
			event = eventV1(event)
		}
		send(rpcSuccess(c.ID, event))
	}
	emit := func(event Object) (err error) {
		mu.Lock()
		defer mu.Unlock()
		if finished || run.ctx.Err() != nil {
			return context.Canceled
		}
		if emitErr != nil {
			return emitErr
		}
		defer func() {
			if recover() != nil {
				err = errors.New("agent event handler panic")
			}
			emitErr = err
		}()
		out, err := s.persist(c, run, event)
		if err != nil {
			return err
		}
		if run.ctx.Err() != nil {
			return context.Canceled
		}
		success(out)
		return nil
	}

	var err error
	if stream && s.opts.Stream != nil {
		err = s.invokeStream(c, msg, emit)
	} else {
		var v Object
		v, err = safeInvoke(s.opts.OnMessage, c, msg)
		if err == nil {
			err = emit(v)
		}
	}
	// Serialize the terminal response with any still-running emit call. After
	// this fence a late callback can neither persist nor touch the writer.
	mu.Lock()
	finished = true
	if err == nil {
		err = emitErr
	}
	mu.Unlock()
	stopped, canceled := context.Cause(run.ctx).(*canceledTask)
	if canceled {
		success(stopped.task)
	} else if err != nil {
		send(failure(err))
	}
	audit := Object{"type": "a2a_message", "agent": c.Principal.Name, "ok": err == nil && !canceled}
	if canceled {
		audit["cancelled"] = true
	}
	s.g.emit(audit)
}

func (s *AgentServer) invokeStream(c *Call, msg Object, emit func(Object) error) (err error) {
	defer func() {
		if recover() != nil {
			err = errors.New("agent stream handler panic")
		}
	}()
	return s.opts.Stream(c, msg, emit)
}

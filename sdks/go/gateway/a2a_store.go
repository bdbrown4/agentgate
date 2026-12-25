package gateway

import (
	"context"
	"errors"
	"slices"
	"sync"
)

// Task updates operate on immutable snapshots. A callback can be retried on
// conflict. A nil next task means "no write", never delete.
type taskChange func(current Object) (next Object, err error)
type taskUpdater interface {
	update(context.Context, string, taskChange) (Object, error)
}

func (s StateTaskStore) update(ctx context.Context, id string, change taskChange) (Object, error) {
	key := "a2a:task:" + id
	for i := 0; i < 128; i++ {
		current, err := s.Get(ctx, id)
		if err != nil {
			return nil, err
		}
		next, err := change(current)
		if err != nil || next == nil {
			return current, err
		}
		var saved bool
		if current == nil {
			saved, err = s.Store.Add(ctx, key, next, s.TTL)
		} else {
			saved, err = s.Store.CompareAndSet(ctx, key, current, next, s.TTL)
		}
		if err != nil {
			return nil, err
		}
		if saved {
			return next, nil
		}
	}
	return nil, errors.New("task update busy")
}

// A memory snapshot never changes after publication. Compare its pointer at
// commit so unrelated tasks and user-supplied owner checks never hold the lock.
type memoryTask struct{ task Object }
type MemoryTaskStore struct {
	Limit int
	mu    sync.Mutex
	tasks map[string]*memoryTask
	order []string
}

func (s *MemoryTaskStore) load(id string) *memoryTask {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.tasks[id]
}
func (s *MemoryTaskStore) Get(_ context.Context, id string) (Object, error) {
	if current := s.load(id); current != nil {
		return clone(current.task), nil
	}
	return nil, nil
}
func (s *MemoryTaskStore) Set(ctx context.Context, task Object) error {
	id := str(task["id"])
	if id == "" {
		return errors.New("missing task id")
	}
	copy := clone(task)
	if copy == nil {
		return errors.New("invalid task")
	}
	_, err := s.update(ctx, id, func(Object) (Object, error) { return copy, nil })
	return err
}
func (s *MemoryTaskStore) update(ctx context.Context, id string, change taskChange) (Object, error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		old := s.load(id)
		var current Object
		if old != nil {
			current = old.task
		}
		next, err := change(current)
		if err != nil || next == nil {
			return current, err
		}
		s.mu.Lock()
		if s.tasks[id] != old {
			s.mu.Unlock()
			continue
		}
		if s.tasks == nil {
			s.tasks = make(map[string]*memoryTask)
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
		s.tasks[id] = &memoryTask{next}
		s.mu.Unlock()
		return next, nil
	}
}

// Third-party TaskStore implementations expose only Get/Set. Serialize each
// task separately in this server, with no gateway-wide lock around I/O. Use
// StateTaskStore when the same task can be written by more than one worker.
type taskLock struct {
	mu   sync.Mutex
	refs int
}

func (s *AgentServer) update(ctx context.Context, id string, change taskChange) (Object, error) {
	if store, ok := s.store.(taskUpdater); ok {
		return store.update(ctx, id, change)
	}
	s.mu.Lock()
	guard := s.locks[id]
	if guard == nil {
		guard = &taskLock{}
		s.locks[id] = guard
	}
	guard.refs++
	s.mu.Unlock()
	guard.mu.Lock()
	defer func() {
		guard.mu.Unlock()
		s.mu.Lock()
		guard.refs--
		if guard.refs == 0 {
			delete(s.locks, id)
		}
		s.mu.Unlock()
	}()
	current, err := s.store.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	next, err := change(current)
	if err != nil || next == nil {
		return current, err
	}
	if err := s.store.Set(ctx, next); err != nil {
		return nil, err
	}
	return next, nil
}

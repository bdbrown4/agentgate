package gateway

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strings"
	"time"
)

func tenantMatches(meta Object, p Principal) bool {
	tenant, hasTenant := meta["tenant"]
	return !hasTenant && p.Tenant == "" || tenant == p.Tenant
}

func (s *AgentServer) owns(task Object, p Principal) bool {
	meta := obj(task["metadata"])
	if !tenantMatches(meta, p) {
		return false
	}
	owner, valid := meta["owner"].(string)
	if s.opts.TaskOwner != nil {
		// No mutable alias to a stored task escapes through an owner hook.
		owner = s.opts.TaskOwner(clone(task))
	} else if !valid && has(meta, "owner") {
		return false
	}
	if p.Anonymous {
		return owner == "" || owner == "anon" || owner == "anonymous" || strings.HasPrefix(owner, "anon:")
	}
	return owner == p.ID
}
func missingTask() error           { return &RequestError{-32001, "Task not found"} }
func cannotCancelTask() error      { return &RequestError{-32002, "Task cannot be canceled"} }
func taskState(task Object) string { return str(obj(task["status"])["state"]) }
func terminalTask(task Object) bool {
	switch taskState(task) {
	case "completed", "canceled", "failed", "rejected":
		return true
	}
	return false
}
func trimmedTask(task Object, opts Object) Object {
	n, ok := numeric(opts["historyLength"])
	if !ok {
		return task
	}
	// Handler-built replies can carry []Object. Convert only when a trim
	// was requested, preserving the untrimmed stored snapshot.
	a := list(task["history"])
	if a == nil && task["history"] != nil {
		a = list(clone(task)["history"])
	}
	out := maps.Clone(task)
	if n <= 0 {
		delete(out, "history")
	} else if int(n) > 0 && int(n) < len(a) {
		out["history"] = a[len(a)-int(n):]
	}
	return out
}

// A chunk is already detached from the handler. Copy just the changed
// containers so snapshots remain immutable as a long answer accumulates.
func applyArtifact(old []any, artifact Object, appendParts bool) []any {
	id := str(artifact["artifactId"])
	if id != "" {
		for i, raw := range old {
			prior := obj(raw)
			if str(prior["artifactId"]) != id {
				continue
			}
			out := slices.Clone(old)
			if appendParts {
				next := maps.Clone(prior)
				parts := list(prior["parts"])
				next["parts"] = append(slices.Clip(parts), list(artifact["parts"])...)
				out[i] = next
			} else {
				out[i] = artifact
			}
			return out
		}
	}
	return append(slices.Clip(old), artifact)
}

// Persist before sending the event, including after a transport disconnect.
// A racing cancellation wins if it commits first. A stale completion must
// never reopen a terminal snapshot.
func (s *AgentServer) persist(c *Call, run *agentRun, event Object) (Object, error) {
	kind := str(event["kind"])
	id := str(event["taskId"])
	if kind == "task" {
		id = str(event["id"])
	} else if kind != "artifact-update" && kind != "status-update" {
		return event, nil
	}
	if id == "" {
		return event, nil
	}
	s.track(run, id)
	value := clone(event)
	if value == nil {
		return nil, errors.New("invalid task event")
	}
	ignored := false
	current, err := s.update(context.WithoutCancel(c.Context), id, func(task Object) (Object, error) {
		if task != nil && !s.owns(task, c.Principal) {
			return nil, missingTask()
		}
		ignored = terminalTask(task)
		if ignored {
			return nil, nil
		}
		if kind == "task" {
			next := maps.Clone(value)
			meta := maps.Clone(obj(value["metadata"]))
			if meta == nil {
				meta = Object{}
			}
			meta["owner"] = c.Principal.ID
			for k, val := range obj(task["metadata"]) {
				if k == "owner" || !has(meta, k) {
					meta[k] = val
				}
			}
			// Only the verified principal can supply the tenant, even if
			// the handler or a remote service returned its own metadata.
			delete(meta, "tenant")
			put(meta, "tenant", c.Principal.Tenant)
			next["metadata"] = meta
			return next, nil
		}
		if task == nil {
			return nil, nil
		}
		next := maps.Clone(task)
		if kind == "status-update" {
			next["status"] = value["status"]
		} else {
			part := obj(value["artifact"])
			if part == nil {
				return nil, errors.New("missing task artifact")
			}
			next["artifacts"] = applyArtifact(list(task["artifacts"]), part, value["append"] == true)
		}
		return next, nil
	})
	if err != nil {
		return nil, err
	}
	if ignored {
		if taskState(current) == "canceled" {
			s.stop(id, current)
		}
		return current, nil
	}
	return event, nil
}

func (s *AgentServer) task(c *Call, params Object, cancel bool) (Object, error) {
	id := str(params["id"])
	reserved := strings.HasPrefix(id, fedTask)
	if !c.Principal.Has(s.opts.Scopes...) || reserved && !s.delegated {
		return nil, missingTask()
	}
	if id == "" {
		return nil, &RequestError{-32602, "Invalid params: id is required"}
	}
	task, err := s.store.Get(c, id)
	if err != nil {
		return nil, err
	}
	if task != nil && !s.owns(task, c.Principal) {
		return nil, missingTask()
	}
	// A completed snapshot is immutable, but access to its source can be
	// revoked. Reauthorize through the read handler, never a cancellation.
	finished := terminalTask(task)
	custom := s.opts.OnGetTask
	if cancel && !finished {
		custom = s.opts.OnCancelTask
	}
	var remote Object
	if custom != nil {
		v, err := custom(c, params)
		if err != nil {
			return nil, err
		}
		if v != nil {
			meta := obj(v["metadata"])
			bound := s.opts.TaskOwner == nil && task != nil && !has(meta, "owner") && !has(meta, "tenant")
			if str(v["id"]) != id || !bound && !s.owns(v, c.Principal) {
				return nil, missingTask()
			}
			if finished {
				if cancel {
					return nil, cannotCancelTask()
				}
				return trimmedTask(task, params), nil
			}
			if !cancel || taskState(v) != "canceled" {
				return trimmedTask(v, params), nil
			}
			remote = v
		}
	}
	if remote == nil && (reserved || task == nil) {
		return nil, missingTask()
	}
	if !cancel {
		return trimmedTask(task, params), nil
	}
	if finished {
		return nil, cannotCancelTask()
	}
	task, err = s.cancel(c, id, remote)
	if err != nil {
		return nil, err
	}
	s.stop(id, task)
	return task, nil
}
func (s *AgentServer) cancel(c *Call, id string, remote Object) (Object, error) {
	return s.update(context.WithoutCancel(c.Context), id, func(task Object) (Object, error) {
		if task == nil && remote != nil && s.owns(remote, c.Principal) {
			snapshot := clone(remote)
			if snapshot == nil {
				return nil, errors.New("invalid canceled task")
			}
			return snapshot, nil
		}
		if task == nil || !s.owns(task, c.Principal) || obj(task["status"]) == nil {
			return nil, missingTask()
		}
		if terminalTask(task) {
			return nil, cannotCancelTask()
		}
		next := maps.Clone(task)
		if remote != nil {
			next["status"] = clone(obj(remote["status"]))
			return next, nil
		}
		status := maps.Clone(obj(task["status"]))
		status["state"] = "canceled"
		status["timestamp"] = time.Now().UTC().Format(time.RFC3339Nano)
		next["status"] = status
		return next, nil
	})
}

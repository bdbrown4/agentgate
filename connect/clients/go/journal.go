package main

import (
	"context"
	"errors"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func identity(name string) *gateway.Principal {
	if name == "" {
		return nil
	}
	p := &gateway.Principal{ID: name, Name: name}
	if name == "admin" {
		p.Scopes = []string{"operations:admin"}
	}
	return p
}
func (c *consumer) journal(ctx context.Context, r obj) (out any, err error) {
	j := gateway.NewOperationJournal(c.store)
	id, detail, caller := str(r["id"]), str(r["detail"]), identity(str(r["caller"]))
	defer func() {
		for key, label := range map[error]string{gateway.ErrOperationConflict: "OperationConflictError", gateway.ErrOperationOwnership: "OperationOwnershipError", gateway.ErrOperationTransition: "OperationTransitionError"} {
			if errors.Is(err, key) {
				out = obj{"error": label}
				err = nil
			}
		}
	}()
	switch str(r["action"]) {
	case "stable":
		s, err := gateway.StableStringify(r["args"])
		if err != nil {
			return nil, err
		}
		h, err := gateway.HashArguments(r["args"])
		return obj{"encoded": s, "hash": h}, err
	case "begin":
		return j.Begin(ctx, gateway.BeginOperationInput{ID: id, Tool: str(r["tool"]), Args: r["args"], Principal: *caller, UpstreamIdempotent: r["safe"] == true})
	case "get":
		return j.Get(ctx, id, caller)
	case "status":
		v, err := j.Status(ctx, id, caller)
		if v == "" {
			return nil, err
		}
		return v, err
	case "cancel":
		return j.Cancel(ctx, id, caller)
	case "retry":
		return j.Retry(ctx, id, caller, r["force"] == true)
	case "start":
		return j.Start(ctx, id)
	case "succeed":
		return j.Succeed(ctx, id, detail)
	case "fail":
		return j.Fail(ctx, id, detail)
	case "markUnknown":
		return j.MarkUnknown(ctx, id, detail)
	case "reconcile":
		o := r["outcome"].(obj)
		return j.Reconcile(ctx, id, str(o["status"]), str(o["resultRef"]), str(o["note"]))
	case "fenceLegacyId":
		return nil, j.FenceLegacyID(ctx, id)
	case "migrate":
		return j.MigrateOperations(ctx, str(r["to"]), r["apply"] == true)
	}
	return nil, errors.New("unknown journal command")
}

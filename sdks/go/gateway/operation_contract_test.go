package gateway

import (
	"context"
	"errors"
	"io"
	"testing"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

type lostClaimStore struct {
	state.Store
	automaticRetry bool
}

func (s lostClaimStore) CompareAndSet(ctx context.Context, key string, expected, value any, ttl time.Duration) (bool, error) {
	won, err := s.Store.CompareAndSet(ctx, key, expected, value, ttl)
	if err != nil || !won || obj(value)["status"] != "running" {
		return won, err
	}
	if s.automaticRetry {
		return s.Store.CompareAndSet(ctx, key, expected, value, ttl)
	}
	return false, io.ErrUnexpectedEOF
}

func TestOperationClaimReplyLoss(t *testing.T) {
	for _, retry := range []bool{true, false} {
		store := state.NewMemoryStore()
		j := NewOperationJournal(lostClaimStore{store, retry})
		ctx := t.Context()
		if _, err := j.Begin(ctx, BeginOperationInput{ID: "demo", Tool: "test"}); err != nil {
			t.Fatal(err)
		}
		claim, err := j.Start(ctx, "demo")
		if err != nil || str(claim["claimToken"]) == "" {
			t.Fatal(claim, err)
		}
		if _, err = j.Start(ctx, "demo"); !errors.Is(err, ErrOperationTransition) {
			t.Fatal("another caller took the claim", err)
		}
		if ok, err := j.InterruptClaim(ctx, claim, false); err != nil || !ok {
			t.Fatal(ok, err)
		}
		current, err := j.Get(ctx, "demo", nil)
		if err != nil || current["status"] != "pending" || has(current, "claimToken") {
			t.Fatal(current, err)
		}
		next, err := j.Start(ctx, "demo")
		if err != nil || claim["claimToken"] == next["claimToken"] {
			t.Fatal(next, err)
		}
		if ok, err := j.InterruptClaim(ctx, claim, false); err != nil || ok {
			t.Fatal("retired worker changed the active claim")
		}
		store.Dispose()
	}
}
func TestOperationLateUncertaintyAfterCancel(t *testing.T) {
	for _, running := range []bool{false, true} {
		store := state.NewMemoryStore()
		j := NewOperationJournal(store)
		ctx := t.Context()
		if _, err := j.Begin(ctx, BeginOperationInput{ID: "demo", Tool: "test"}); err != nil {
			t.Fatal(err)
		}
		if running {
			if _, err := j.Start(ctx, "demo"); err != nil {
				t.Fatal(err)
			}
		}
		row, err := j.Cancel(ctx, "demo", nil)
		if err != nil || has(row, "claimToken") || (row["cancelledFrom"] == "running") != running {
			t.Fatal(row, err)
		}
		row, err = j.MarkUnknown(ctx, "demo", "Outcome to confirm")
		if running {
			if err != nil || row["status"] != "unknown" || has(row, "cancelledFrom") {
				t.Fatal(row, err)
			}
		} else if !errors.Is(err, ErrOperationTransition) {
			t.Fatal("unstarted cancellation was overwritten")
		}
		store.Dispose()
	}
}

package transactions_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/bdbrown4/agentgate/sdks/go/state"
	tx "github.com/bdbrown4/agentgate/sdks/go/transactions"
)

func allow(context.Context) (bool, error) { return true, nil }
func capture(context.Context, tx.Context) (tx.Resolution, error) {
	return tx.Resolution{Status: "succeeded", Reference: "receipt"}, nil
}
func intent() tx.Intent {
	return tx.Intent{Merchant: "shop", PurchaseID: "sale", Effect: "capture", Subject: "buyer", TermsHash: strings.Repeat("a", 64)}
}

func TestInterruptedWorker(t *testing.T) {
	store := state.NewMemoryStore()
	defer store.Dispose()
	j := tx.NewJournal(store)
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	var called tx.Context
	_, err := j.Execute(ctx, intent(), "mcp", allow, func(_ context.Context, c tx.Context) (tx.Resolution, error) {
		called = c
		stop()
		return tx.Resolution{}, errors.New("private")
	})
	if !errors.Is(err, tx.ErrStore) {
		t.Fatal(err)
	}
	next := tx.NewJournal(store)
	pending, err := next.Execute(t.Context(), intent(), "http", allow, func(context.Context, tx.Context) (tx.Resolution, error) {
		t.Fatal("dispatched twice")
		return tx.Resolution{}, nil
	})
	if err != nil || pending.Status != "running" {
		t.Fatal(pending, err)
	}
	result, err := next.Recover(t.Context(), intent(), allow, func(ctx context.Context, op tx.Context) (tx.Resolution, error) {
		if op != called {
			t.Fatal("lookup used retry route")
		}
		return capture(ctx, op)
	})
	if err != nil || result.Reference != "receipt" {
		t.Fatal(result, err)
	}
}

func TestCompetingEvidence(t *testing.T) {
	store := state.NewMemoryStore()
	defer store.Dispose()
	j := tx.NewJournal(store)
	_, err := j.Execute(t.Context(), intent(), "acp", allow, func(ctx context.Context, _ tx.Context) (tx.Resolution, error) {
		if _, err := j.Recover(ctx, intent(), allow, capture); err != nil {
			t.Fatal(err)
		}
		return tx.Resolution{Status: "cancelled"}, nil
	})
	if !errors.Is(err, tx.ErrInconsistent) {
		t.Fatal(err)
	}
	row, err := j.Inspect(t.Context(), intent(), allow)
	if err != nil || row.Reference != "receipt" {
		t.Fatal(row, err)
	}
}

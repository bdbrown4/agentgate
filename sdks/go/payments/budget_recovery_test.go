package payments

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

func testHold(id string, minor int64) Hold {
	return Hold{ID: id, PrincipalID: "customer", OperationID: "order:" + id, Amount: Money{minor, MoneyFormat{Code: "USD", Decimals: 2}}}
}

func windowBudget(store state.Store, cap int64) *SpendBudget {
	return &SpendBudget{Store: store, Limits: []SpendLimit{{Currency: "USD", Decimals: 2, PerWindow: &cap}}}
}

type interruptedBudgetStore struct {
	*state.MemoryStore
	failIndex, loseLock, loseReply bool
	batches                        int
}

func (s *interruptedBudgetStore) GetMany(ctx context.Context, keys []string) (map[string]any, error) {
	s.batches++
	return s.MemoryStore.GetMany(ctx, keys)
}
func (s *interruptedBudgetStore) CompareAndSet(ctx context.Context, key string, old, next any, ttl time.Duration) (bool, error) {
	if s.failIndex && strings.Contains(key, ":live:") {
		s.failIndex = false
		return false, errors.New("temporary storage failure")
	}
	return s.MemoryStore.CompareAndSet(ctx, key, old, next, ttl)
}
func (s *interruptedBudgetStore) Add(ctx context.Context, key string, value any, ttl time.Duration) (bool, error) {
	won, err := s.MemoryStore.Add(ctx, key, value, ttl)
	if won && strings.HasSuffix(key, ":lock") {
		switch {
		case s.loseLock:
			// Simulate expiry and reacquisition before this owner continues.
			_ = s.MemoryStore.Set(ctx, key, object{"owner": "new worker"}, ttl)
		case s.loseReply:
			// A Redis library can repeat SET NX and report a loss after it succeeded.
			return false, nil
		}
	}
	return won, err
}

func TestSpendBudgetInterruptedChecks(t *testing.T) {
	ctx := t.Context()
	m := &interruptedBudgetStore{MemoryStore: state.NewMemoryStore()}
	defer m.Dispose()
	b := windowBudget(m, 450)
	a, err := b.Reserve(ctx, testHold("a", 250))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = b.Settle(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	m.failIndex = true
	h := testHold("b", 250)
	var exceeded *BudgetExceededError
	if _, err = b.Reserve(ctx, h); err == nil || errors.As(err, &exceeded) {
		t.Fatalf("storage error incorrectly classified: %v", err)
	}
	if v, _ := b.get(ctx, h.ID); v == nil || v.State != "held" {
		t.Fatalf("no interrupted hold: %#v", v)
	}
	for range 2 {
		if _, err = b.Reserve(ctx, h); !errors.As(err, &exceeded) || !strings.Contains(err.Error(), "4.50 USD") {
			t.Fatalf("resumed payment bypassed budget or misstated price: %v", err)
		}
		if v, _ := b.get(ctx, h.ID); v == nil || v.State != "released" {
			t.Fatalf("bad refused hold: %#v", v)
		}
	}
	m.batches = 0
	if n, err := b.WindowTotal(ctx, "USD"); err != nil || n != 250 || m.batches != 1 {
		t.Fatalf("total=%d err=%v batches=%d", n, err, m.batches)
	}
}

func TestSpendBudgetLeaseOwnership(t *testing.T) {
	ctx := t.Context()
	m := &interruptedBudgetStore{MemoryStore: state.NewMemoryStore(), loseReply: true}
	defer m.Dispose()
	b := windowBudget(m, 450)
	if _, err := b.Reserve(ctx, testHold("a", 100)); err != nil {
		t.Fatal(err)
	}
	m.loseLock = true
	h := testHold("b", 100)
	for range 2 {
		if _, err := b.Reserve(ctx, h); !errors.Is(err, ErrBudgetBusy) {
			t.Fatalf("not transient: %v", err)
		}
		if v, _ := b.get(ctx, h.ID); v != nil {
			t.Fatalf("stale reservation written: %+v", v)
		}
		if lock, _ := m.Get(ctx, b.key(h.ID)+":lock"); asObject(lock)["owner"] != "new worker" {
			t.Fatal("lease clobbered")
		}
	}
}

func TestSpendBudgetRetention(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		m := state.NewMemoryStore()
		defer m.Dispose()
		b := windowBudget(m, 450)
		h := testHold("a", 250)
		if _, err := b.Reserve(ctx, h); err != nil {
			t.Fatal(err)
		}
		time.Sleep(17 * time.Minute)
		if v, _ := b.get(ctx, h.ID); v != nil {
			t.Fatalf("hold retained too long: %v", v)
		}
		for range 2 {
			if err := b.confirm(ctx, h); err != nil {
				t.Fatal(err)
			}
		}
		if n, err := b.WindowTotal(ctx, "USD"); err != nil || n != 250 {
			t.Fatalf("bad late capture total: %v %v", n, err)
		}
		time.Sleep(24 * time.Hour)
		if index, _ := m.Get(ctx, b.liveKey("USD")); index != nil {
			t.Fatalf("stale index: %v", index)
		}
		if n, err := b.WindowTotal(ctx, "USD"); err != nil || n != 0 {
			t.Fatalf("cross-window leakage: %v %v", n, err)
		}
	})
}

func TestSpendBudgetConcurrentReservations(t *testing.T) {
	ctx := t.Context()
	m := state.NewMemoryStore()
	defer m.Dispose()
	b := windowBudget(m, 10000)
	var workers sync.WaitGroup
	for i := range 60 {
		workers.Go(func() {
			if _, err := b.Reserve(ctx, testHold(fmt.Sprint(i), 100)); err != nil {
				t.Errorf("reservation %d: %v", i, err)
			}
		})
	}
	workers.Wait()
	if n, err := b.WindowTotal(ctx, "USD"); err != nil || n != 6000 {
		t.Fatalf("lost holds: %d %v", n, err)
	}
}

func TestSpendBudgetWithoutWindow(t *testing.T) {
	ctx := t.Context()
	m := state.NewMemoryStore()
	defer m.Dispose()
	perOperation := int64(250)
	b := &SpendBudget{Store: m, Limits: []SpendLimit{{Currency: "USD", Decimals: 2, PerOperation: &perOperation}}}
	if _, err := b.Reserve(ctx, testHold("a", 250)); err != nil {
		t.Fatal(err)
	}
	if index, _ := m.Get(ctx, b.liveKey("USD")); index != nil {
		t.Fatalf("unbounded index: %v", index)
	}
	if n, err := windowBudget(m, 450).WindowTotal(ctx, "USD"); err != nil || n != 250 {
		t.Fatalf("rebuilt index: %v %v", n, err)
	}
}

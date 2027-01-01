package payments

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/state"
)

func testPayment(key string) PayInput {
	return PayInput{
		Principal: ag.Principal{ID: "alice", Name: "Buyer"}, Tool: "buy", Action: "checkout:pay",
		Merchant: "Demo", Total: testHold("", 250).Amount, IdempotencyKey: key,
		Items: []Item{{ID: "tea", Quantity: 2, Unit: testHold("", 125).Amount}},
	}
}

func testProcessor(t *testing.T, behavior ...string) *SandboxMethod {
	t.Helper()
	t.Setenv("AGENTGATE_ALLOW_SANDBOX", "1")
	t.Setenv("NODE_ENV", "test")
	return NewSandboxMethod(behavior...)
}

type testMethod struct {
	*SandboxMethod
	onDispatch func(DispatchInput)
	barrier    *sync.WaitGroup
}

func (m *testMethod) Idempotent() bool { return false }
func (m *testMethod) Dispatch(ctx context.Context, in DispatchInput) (DispatchResult, error) {
	r, err := m.SandboxMethod.Dispatch(ctx, in)
	if m.onDispatch != nil {
		m.onDispatch(in)
	}
	return r, err
}
func (m *testMethod) Status(ctx context.Context, key, ref string) (Evidence, error) {
	if m.barrier != nil {
		m.barrier.Done()
		m.barrier.Wait()
	}
	return m.SandboxMethod.Status(ctx, key, ref)
}

func TestPaymentPanicAndCancellation(t *testing.T) {
	for _, cancelled := range []bool{false, true} {
		ctx := t.Context()
		store := state.NewMemoryStore()
		defer store.Dispose()
		method := &testMethod{SandboxMethod: testProcessor(t)}
		engine := NewPaymentsEngine(store, method)
		in := testPayment("interrupted")
		method.onDispatch = func(d DispatchInput) {
			if cancelled {
				if _, err := engine.Journal.Cancel(ctx, d.OperationID, &in.Principal); err != nil {
					t.Fatal(err)
				}
			}
			panic("synthetic lost reply")
		}
		out, err := engine.Pay(ctx, in)
		if err != nil || out["result"] != "needs-reconcile" {
			t.Fatalf("out=%v err=%v", out, err)
		}
		id := asString(out["operationId"])
		row, err := engine.Journal.Get(ctx, id, nil)
		if err != nil || row["status"] != "unknown" || row["upstreamIdempotent"] != false {
			t.Fatalf("row=%v err=%v", row, err)
		}
		if r, err := engine.Journal.Retry(ctx, id, &in.Principal, false); err != nil || r.Allowed {
			t.Fatalf("unsafe retry: %v %v", r, err)
		}
		answer, err := engine.Reconcile(ctx, id)
		if err != nil || answer["result"] != "succeeded" || asObject(answer["receipt"])["status"] != "captured" {
			t.Fatalf("answer=%v err=%v", answer, err)
		}
		if again, err := engine.Pay(ctx, in); err != nil || again["result"] != "already-paid" || len(method.Dispatches()) != 1 {
			t.Fatalf("unexpected replay: %v %v", again, err)
		}
	}
}

func TestLateCaptureAndConcurrentReconcile(t *testing.T) {
	method := &testMethod{SandboxMethod: testProcessor(t, "commit-then-drop"), barrier: &sync.WaitGroup{}}
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		store := state.NewMemoryStore()
		defer store.Dispose()
		engine := NewPaymentsEngine(store, method)
		engine.Budget = windowBudget(store, 450)
		out, err := engine.Pay(ctx, testPayment("late"))
		if err != nil || out["result"] != "needs-reconcile" {
			t.Fatalf("out=%v err=%v", out, err)
		}
		time.Sleep(17 * time.Minute)
		if n, err := engine.Budget.WindowTotal(ctx, "USD"); err != nil || n != 0 {
			t.Fatalf("hold should be expired: %v %v", n, err)
		}
		method.barrier.Add(2)
		var workers sync.WaitGroup
		for range 2 {
			workers.Go(func() {
				a, err := engine.Reconcile(ctx, asString(out["operationId"]))
				if err != nil || a["result"] != "succeeded" {
					t.Errorf("reconcile=%v err=%v", a, err)
				}
			})
		}
		workers.Wait()
		if next, err := engine.Pay(ctx, testPayment("new")); err != nil || next["result"] != "declined" {
			t.Fatalf("confirmation bypassed cap: %v %v", next, err)
		}
		if n, err := engine.Budget.WindowTotal(ctx, "USD"); err != nil || n != 250 || method.Captures() != 1 {
			t.Fatalf("incorrectly charged: %d %v", n, err)
		}
	})
}

type journalFaultStore struct {
	*state.MemoryStore
	fail             string
	persistent, lost bool
}

func (s *journalFaultStore) CompareAndSet(ctx context.Context, key string, old, v any, ttl time.Duration) (bool, error) {
	status := asString(asObject(v)["status"])
	if strings.HasPrefix(key, "operations:op:") && (s.fail == "any-terminal" && status != "running" || status == s.fail) {
		if !s.persistent {
			s.fail = ""
		}
		if s.lost {
			_, err := s.MemoryStore.CompareAndSet(ctx, key, old, v, ttl)
			return false, err
		}
		return false, errors.New("temporary status write failure")
	}
	return s.MemoryStore.CompareAndSet(ctx, key, old, v, ttl)
}

func TestInterruptedJournalWritesAndStaleOwner(t *testing.T) {
	for _, test := range []struct {
		status, behavior, want string
		lost                   bool
	}{
		{"running", "capture", "paid", true},
		{"failed", "fail-before", "failed", false},
		{"unknown", "commit-then-drop", "needs-reconcile", false},
		{"succeeded", "capture", "paid", false},
		{"succeeded", "capture", "paid", true},
	} {
		m := &journalFaultStore{MemoryStore: state.NewMemoryStore(), fail: test.status, lost: test.lost}
		defer m.Dispose()
		processor := testProcessor(t, test.behavior)
		engine := NewPaymentsEngine(m, processor)
		if out, err := engine.Pay(t.Context(), testPayment(test.status)); err != nil || out["result"] != test.want || len(processor.Dispatches()) != 1 {
			t.Fatalf("status=%v out=%v err=%v", test, out, err)
		}
	}
	processor := testProcessor(t)
	synctest.Test(t, func(t *testing.T) {
		m := &journalFaultStore{MemoryStore: state.NewMemoryStore(), fail: "any-terminal", persistent: true}
		defer m.Dispose()
		engine := NewPaymentsEngine(m, processor)
		out, err := engine.Pay(t.Context(), testPayment("stale"))
		if err == nil || out["result"] != "needs-reconcile" {
			t.Fatalf("expected persistent fault: %v %v", out, err)
		}
		id := asString(out["operationId"])
		m.fail = ""
		if current, err := engine.Reconcile(t.Context(), id); err != nil || current["result"] != "still-unknown" {
			t.Fatalf("took active claim: %v %v", current, err)
		}
		time.Sleep(16 * time.Minute)
		if current, err := engine.Reconcile(t.Context(), id); err != nil || current["result"] != "succeeded" || len(processor.Dispatches()) != 1 {
			t.Fatalf("stale recovery failed: %v %v", current, err)
		}
	})
}

// Return the last ownership read after a client cancellation or a storage
// interruption. Both happen after Reserve and before the provider call.
type interruptedClaimRead struct {
	state.Store
	onRead func() error
}

func (s *interruptedClaimRead) Get(ctx context.Context, key string) (any, error) {
	value, err := s.Store.Get(ctx, key)
	if err == nil && s.onRead != nil && asObject(value)["status"] == "running" {
		callback := s.onRead
		s.onRead = nil
		if err := callback(); err != nil {
			return nil, err
		}
	}
	return value, err
}

func TestInterruptedBeforePaymentDispatch(t *testing.T) {
	unavailable := errors.New("ownership read interrupted")
	for _, want := range []error{unavailable, context.Canceled} {
		t.Run(want.Error(), func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			store := state.NewMemoryStore()
			defer store.Dispose()
			fault := &interruptedClaimRead{Store: store, onRead: func() error {
				if want == context.Canceled {
					cancel()
					return nil
				}
				return unavailable
			}}
			method := testProcessor(t)
			engine := NewPaymentsEngine(fault, method)
			engine.Budget = windowBudget(store, 300)
			policy, err := ag.NewToolPolicy([]ag.PolicyRule{ag.AllowOnce("buy")}, ag.PolicyOptions{})
			if err != nil {
				t.Fatal(err)
			}
			engine.Policy = policy
			input := testPayment("interrupted-read")
			out, err := engine.Pay(ctx, input)
			if !errors.Is(err, want) || len(method.Dispatches()) != 0 {
				t.Fatalf("interruption reached the provider: %v, %v, calls=%d", out, err, len(method.Dispatches()))
			}
			if n, err := engine.Budget.WindowTotal(t.Context(), "USD"); err != nil || n != 0 {
				t.Fatalf("undispatched attempt retained a hold: total=%v, err=%v", n, err)
			}
			for _, expected := range []string{"paid", "already-paid"} {
				out, err = engine.Pay(t.Context(), input)
				if err != nil || out["result"] != expected || len(method.Dispatches()) != 1 {
					t.Fatalf("expected %s after recovery, got %v, %v, calls=%d", expected, out, err, len(method.Dispatches()))
				}
			}
			if n, err := engine.Budget.WindowTotal(t.Context(), "USD"); err != nil || n != 250 {
				t.Fatalf("expected one capture after retry, total=%v, err=%v", n, err)
			}
		})
	}
}

type paymentTermsStore struct {
	state.Store
	onTerms func()
}

func (s *paymentTermsStore) Set(ctx context.Context, key string, value any, ttl time.Duration) error {
	if strings.HasPrefix(key, termsKey("")) {
		s.onTerms()
	}
	return s.Store.Set(ctx, key, value, ttl)
}

func TestJournalCancellationBeforeDispatchFreesHold(t *testing.T) {
	ctx := t.Context()
	store := state.NewMemoryStore()
	defer store.Dispose()
	terms := &paymentTermsStore{Store: store}
	method := testProcessor(t)
	engine := NewPaymentsEngine(terms, method)
	engine.Budget = windowBudget(store, 300)
	input := testPayment("cancel-before-dispatch")
	id, _, _, err := engine.resolve(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	terms.onTerms = func() {
		if _, err := engine.Journal.Cancel(ctx, id, &input.Principal); err != nil {
			t.Fatal(err)
		}
	}

	result, err := engine.Pay(ctx, input)
	if err != nil || result["result"] != "needs-reconcile" || len(method.Dispatches()) != 0 {
		t.Fatalf("cancelled claim reached dispatch: %v, %v, calls=%d", result, err, len(method.Dispatches()))
	}
	if status, err := engine.Journal.Status(ctx, id, nil); err != nil || status != "cancelled" {
		t.Fatalf("expected cancelled journal entry: %s, %v", status, err)
	}
	if total, err := engine.Budget.WindowTotal(ctx, "USD"); err != nil || total != 0 {
		t.Fatalf("cancelled attempt retained a hold: %v, %v", total, err)
	}
}

func TestPaymentPolicyMustStayValidThroughDispatch(t *testing.T) {
	for _, change := range []string{"added", "removed", "replaced", "paused"} {
		t.Run(change, func(t *testing.T) {
			store := state.NewMemoryStore()
			defer store.Dispose()
			terms := &paymentTermsStore{Store: store}
			method := testProcessor(t)
			engine := NewPaymentsEngine(terms, method)
			engine.Budget = windowBudget(store, 300)

			newPolicy := func(effect ag.PolicyEffect) *ag.ToolPolicy {
				policy, err := ag.NewToolPolicy(nil, ag.PolicyOptions{DefaultEffect: effect})
				if err != nil {
					t.Fatal(err)
				}
				return policy
			}
			if change != "added" {
				engine.Policy = newPolicy(ag.Allow)
			}
			// Reconfigure in a host callback, on the same goroutine as Pay.
			terms.onTerms = func() {
				switch change {
				case "removed":
					engine.Policy = nil
				case "paused":
					engine.Policy.Pause()
				default:
					engine.Policy = newPolicy(ag.Deny)
				}
			}
			out, err := engine.Pay(t.Context(), testPayment(change))
			if err != nil || out["result"] != "declined" || len(method.Dispatches()) != 0 {
				t.Fatalf("expected a refusal before dispatch, got %v, err=%v", out, err)
			}
			if n, err := engine.Budget.WindowTotal(t.Context(), "USD"); err != nil || n != 0 {
				t.Fatalf("expected released hold, total=%v err=%v", n, err)
			}
		})
	}
}

func TestPaymentPolicyReplayAndIndependentApproval(t *testing.T) {
	ctx := t.Context()
	m := state.NewMemoryStore()
	defer m.Dispose()
	processor := testProcessor(t)
	engine := NewPaymentsEngine(m, processor)
	var err error
	engine.Policy, err = ag.NewToolPolicy([]ag.PolicyRule{ag.AllowOnce("buy")}, ag.PolicyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	engine.Approvals, err = ag.NewApprovalGate(ag.ApprovalOptions{Store: m, URL: func(id string) string { return "https://shop.example/approve/" + id }})
	if err != nil {
		t.Fatal(err)
	}
	in := testPayment("review")
	out, err := engine.Pay(ctx, in)
	if err != nil || out["result"] != "needs-approval" {
		t.Fatalf("%v %v", out, err)
	}
	if _, err = engine.Approvals.Decide(ctx, asString(out["approvalId"]), "approve", &in.Principal); err != nil {
		t.Fatal(err)
	}
	next, err := engine.Pay(ctx, in)
	if err != nil || next["result"] != "needs-approval" || next["approvalId"] == out["approvalId"] || processor.Captures() != 0 {
		t.Fatalf("self approval: %v %v", next, err)
	}
	if _, err = engine.Approvals.Decide(ctx, asString(next["approvalId"]), "approve", &ag.Principal{ID: "reviewer"}); err != nil {
		t.Fatal(err)
	}
	out, err = engine.Pay(ctx, in)
	if err != nil || out["result"] != "paid" {
		t.Fatalf("approval: %v %v", out, err)
	}
	message, err := present(out)
	if err != nil || !strings.Contains(asString(message["content"].([]object)[0]["text"]), "Paid: 2.50 USD") {
		t.Fatalf("wrong units: %v %v", message, err)
	}
	engine.Policy.Pause()
	if out, err = engine.Pay(ctx, in); err != nil || out["result"] != "already-paid" || len(processor.Dispatches()) != 1 {
		t.Fatalf("paused replay: %v %v", out, err)
	}
	in.Total.Minor++
	if out, err = engine.Pay(ctx, in); err != nil || out["result"] != "declined" || out["receipt"] != nil {
		t.Fatalf("mismatched terms: %v %v", out, err)
	}
}

type testPricing struct {
	PriceResolver
	fault bool
}

func (p testPricing) Price(ctx context.Context, id string, n int) (Money, error) {
	if p.fault {
		return Money{}, errors.New("private back office error")
	}
	return p.PriceResolver.Price(ctx, id, n)
}

func TestPaymentSurfaceValidation(t *testing.T) {
	ctx := t.Context()
	m := state.NewMemoryStore()
	defer m.Dispose()
	processor := testProcessor(t)
	engine := NewPaymentsEngine(m, processor)
	if _, err := engine.Pay(ctx, testPayment(strings.Repeat("x", 256))); err == nil || len(processor.Dispatches()) != 0 {
		t.Fatal("oversized payment key accepted")
	}
	g, err := ag.New(ag.Options{Name: "Test", URL: "https://shop.example", Verify: func(context.Context, string, *http.Request) (*ag.Principal, error) {
		return &ag.Principal{ID: "client", Scopes: []string{"payments:read", "payments:pay"}}, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	pricing := testPricing{PriceResolver: CatalogPrice(map[string]Money{"tea": testHold("", 125).Amount}, "1")}
	surface, err := MountPayments(g, PaymentsSurface{Merchant: "Test", Engine: engine, Price: pricing})
	if err != nil {
		t.Fatal(err)
	}
	if quote, err := surface.Quote(ctx, "tea", 2); err != nil || quote.Unit.Minor != 125 || quote.Total.Minor != 250 {
		t.Fatalf("incorrect exact price: %v %v", quote, err)
	}
	request := func(method, path, body string, want int) {
		t.Helper()
		r := httptest.NewRequest(method, "https://shop.example/payments/"+path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer fixture")
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != want || strings.Contains(w.Body.String(), "private") {
			t.Fatalf("status=%v response=%s", w.Code, w.Body.String())
		}
	}
	request("GET", "quote?item=missing", "", 400)
	request("POST", "pay", `{"item":"tea","idempotencyKey":"`+strings.Repeat("x", 256)+`"}`, 400)
	request("POST", "pay", `{"item":"tea","idempotencyKey":"`+strings.Repeat("x", 255)+`"}`, 200)
	pricing.fault = true
	surface.Price = pricing
	request("GET", "quote?item=tea", "", 500)
	request("POST", "pay", `{"item":"tea","idempotencyKey":"failure"}`, 500)
	if len(processor.Dispatches()) != 1 {
		t.Fatal("unexpected processor work")
	}
}

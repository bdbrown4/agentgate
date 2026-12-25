package payments

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/state"
)

type acpTestShop struct {
	t *testing.T
	g *ag.Gateway
	s *ACPSurface
	m *SandboxACPMerchant
	p *SandboxMethod
}

func newACPTestShop(t *testing.T, currency string, behavior ...string) *acpTestShop {
	t.Helper()
	sandbox := testProcessor(t, behavior...)
	store := state.NewMemoryStore()
	t.Cleanup(store.Dispose)
	g, err := ag.New(ag.Options{Name: "Shop", URL: "https://shop.example", MaxBodyBytes: 2 << 20, Verify: func(context.Context, string, *http.Request) (*ag.Principal, error) {
		return &ag.Principal{ID: "customer", Scopes: []string{"payments:pay"}}, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	f, err := commerceFormat(currency)
	if err != nil {
		t.Fatal(err)
	}
	m, err := NewSandboxACPMerchant(SandboxACPOptions{Currency: currency, Catalog: map[string]SandboxACPProduct{"tea": {Name: "Tea", Price: Money{250, f}}}})
	if err != nil {
		t.Fatal(err)
	}
	s, err := MountACP(g, ACPSurface{Engine: NewPaymentsEngine(store, sandbox), Store: store, Merchant: &m.ACPMerchantHost, Method: func(object) string { return "sandbox" }})
	if err != nil {
		t.Fatal(err)
	}
	return &acpTestShop{t, g, s, m, sandbox}
}

func (shop *acpTestShop) request(ctx context.Context, path, key string, data object, status int) object {
	shop.t.Helper()
	method := http.MethodPost
	if data == nil {
		method = http.MethodGet
	}
	b, err := json.Marshal(data)
	if err != nil {
		shop.t.Fatal(err)
	}
	r := httptest.NewRequestWithContext(ctx, method, "https://shop.example/checkout_sessions"+path, bytes.NewReader(b))
	r.Header.Set("Authorization", "Bearer test")
	r.Header.Set("API-Version", ACPSnapshot)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Idempotency-Key", key)
	w := httptest.NewRecorder()
	shop.g.ServeHTTP(w, r)
	var body object
	if err = json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != status {
		shop.t.Fatalf("%s: got %d, want %d: %.240s (%v)", path, w.Code, status, w.Body.String(), err)
	}
	if strings.Contains(w.Body.String(), "spt_sbx_") {
		shop.t.Fatal("payment token disclosed")
	}
	if status == 202 && (w.Header().Get("Location") == "" || !strings.Contains(w.Body.String(), w.Header().Get("Location")) || len(body["links"].([]any)) != 0) {
		shop.t.Fatal("invalid approval pointer")
	}
	return body
}

func (shop *acpTestShop) start() string {
	shop.t.Helper()
	out := shop.request(shop.t.Context(), "", "start", object{"line_items": []object{{"id": "tea", "quantity": 2}}}, 201)
	return "/" + asString(out["id"])
}
func (shop *acpTestShop) credential(path string) object {
	token := shop.m.IssueToken("customer", strings.TrimPrefix(path, "/"))
	return object{"payment_data": object{"handler_id": "sandbox_token", "instrument": object{"type": "card", "credential": object{"type": "sandbox", "token": token}}}}
}

func TestACPProviderReplyLost(t *testing.T) {
	ctx := t.Context()
	shop := newACPTestShop(t, "USD", "commit-then-drop")
	path := shop.start()
	for _, key := range []string{"first", "new-http-key"} {
		r := shop.request(ctx, path+"/complete", key, shop.credential(path), 409)
		if r["status"] != "complete_in_progress" || r["operation_id"] != nil || r["operationId"] != nil {
			t.Fatalf("wrong response: %v", r)
		}
		shop.request(ctx, path+"/cancel", key, object{}, 409)
	}
	if shop.p.Captures() != 1 || len(shop.p.Dispatches()) != 1 {
		t.Fatal("ambiguous capture was dispatched twice")
	}
}

func TestACPDisconnectKeepsOrder(t *testing.T) {
	shop := newACPTestShop(t, "JPY")
	path := shop.start()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	shop.s.Engine.Methods = []PaymentMethod{&testMethod{SandboxMethod: shop.p, onDispatch: func(DispatchInput) { cancel() }}}
	order := shop.m.CreateOrder
	shop.m.CreateOrder = func(ctx context.Context, in ACPOrderInput) (object, error) {
		if _, ok := ctx.Deadline(); ctx.Err() != nil || !ok {
			t.Fatal("checkout finalization has no live bounded context")
		}
		return order(ctx, in)
	}
	data := shop.credential(path)
	data["buyer"] = object{"first_name": "Tester"}
	pay := shop.request(ctx, path+"/complete", "buy", data, 200)
	if pay["status"] != "completed" || asObject(pay["buyer"])["first_name"] != "Tester" || acpTotal(pay) != 500 {
		t.Fatalf("wrong order: %+v", pay)
	}
	if shop.p.Dispatches()[0].Amount.Format.Decimals != 0 {
		t.Fatal("yen precision")
	}
	retry := shop.request(t.Context(), path+"/complete", "again", object{}, 200)
	if retry["status"] != "completed" || shop.p.Captures() != 1 || len(shop.m.orders) != 1 {
		t.Fatal("recovery changed settled order")
	}
}

func TestACPDefinitiveFailuresCanRetry(t *testing.T) {
	ctx := t.Context()
	shop := newACPTestShop(t, "USD", "fail-before")
	path := shop.start()
	shop.request(ctx, path+"/complete", "declined", shop.credential(path), 502)
	if r := shop.request(ctx, path, "", nil, 200); r["status"] != "ready_for_payment" {
		t.Fatal("cart locked after definitive refusal")
	}
	shop.request(ctx, path+"/complete", "different", shop.credential(path), 200)
	d := shop.p.Dispatches()
	if len(d) != 2 || d[0].IdempotencyKey == d[1].IdempotencyKey || !strings.HasSuffix(d[1].IdempotencyKey, "%3Aa1") || shop.p.Captures() != 1 {
		t.Fatal("no new provider key after definitive decline")
	}
}

func TestACPErrorsBeforeDispatchUnlockSession(t *testing.T) {
	ctx := t.Context()
	shop := newACPTestShop(t, "USD")
	path := shop.start()
	validated := 0
	shop.m.ValidateToken = func(context.Context, ACPTokenInput) error { validated++; return nil }
	shop.s.Method = func(object) string { return "" }
	if res := shop.request(ctx, path+"/complete", "unmapped", shop.credential(path), 400); res["code"] != "unsupported_handler" || validated != 0 {
		t.Fatal("unmapped handler validated or used a default processor")
	}
	shop.s.Method = func(object) string { return "sandbox" }
	invalid := shop.credential(path)
	asObject(invalid["payment_data"])["token"] = "other"
	shop.request(ctx, path+"/complete", "conflict", invalid, 400)
	if validated != 0 {
		t.Fatal("conflicting tokens accepted")
	}
	shop.s.Method = func(object) string { return "uninstalled" }
	shop.request(ctx, path+"/complete", "bad", shop.credential(path), 502)
	shop.request(ctx, path, "edit", object{}, 200)
	shop.request(ctx, path+"/cancel", "close", object{}, 200)
	if len(shop.p.Dispatches()) != 0 {
		t.Fatal("unexpected dispatch")
	}
}

type expiringConsent struct {
	expired bool
	calls   int
}

func (*expiringConsent) MerchantID() string { return "shop" }
func (v *expiringConsent) VerifyPair(_ context.Context, _ object, _ Money, _ []Item) (object, error) {
	v.calls++
	if v.expired {
		return nil, errors.New("checkout expired")
	}
	return object{"checkoutHash": "ticket"}, nil
}

func TestACPExpiredAuthorizationAfterCapture(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		shop := newACPTestShop(t, "USD")
		shop.s.SessionTTL = time.Minute
		shop.m.SignCheckout = func(context.Context, object) (string, error) { return "ticket", nil }
		verifier := &expiringConsent{}
		shop.s.Engine.AP2 = verifier
		path := shop.start()
		data := shop.credential(path)
		token, _ := acpCredential(asObject(data["payment_data"]))
		data["mandates"] = object{"checkout": "wallet", "payment": "authorization", "checkout_jwt": "ticket"}
		create := shop.m.CreateOrder
		shop.m.CreateOrder = func(context.Context, ACPOrderInput) (object, error) {
			return nil, errors.New("simulated inventory outage " + token)
		}
		var logged bytes.Buffer
		prev := log.Writer()
		log.SetOutput(&logged)
		defer log.SetOutput(prev)
		shop.request(ctx, path+"/complete", "one", data, 500)
		if !strings.Contains(logged.String(), "inventory outage") || !strings.Contains(logged.String(), path[1:]) || strings.Contains(logged.String(), token) {
			t.Fatal("merchant error context or redaction missing")
		}
		shop.m.CreateOrder = create
		verifier.expired = true
		time.Sleep(12 * time.Minute)
		out := shop.request(ctx, path+"/complete", "one", data, 200)
		if out["status"] != "completed" || verifier.calls != 1 || len(shop.p.Dispatches()) != 1 || len(shop.m.orders) != 1 {
			t.Fatal("stale authorization reused or replay lost")
		}
	})
}

func TestACPRefundNeverCreatesOrder(t *testing.T) {
	ctx := t.Context()
	shop := newACPTestShop(t, "USD", "commit-then-drop")
	path := shop.start()
	data := shop.credential(path)
	shop.request(ctx, path+"/complete", "one", data, 409)
	key := shop.p.Dispatches()[0].IdempotencyKey
	shop.p.mu.Lock()
	entry := shop.p.ledger[key]
	entry.State = "refunded"
	shop.p.ledger[key] = entry
	shop.p.mu.Unlock()
	if res, err := shop.s.Engine.Reconcile(ctx, entry.OperationID); err != nil || asObject(res["receipt"])["status"] != "refunded" {
		t.Fatalf("refund: %v %v", res, err)
	}
	if res := shop.request(ctx, path+"/complete", "two", data, 409); res["code"] != "payment_refunded" {
		t.Fatal("returned stale payment")
	}
	if len(shop.m.orders) != 0 || len(shop.m.tokens) != 1 || len(shop.p.Dispatches()) != 1 {
		t.Fatal("created order or redeemed token after refund")
	}
}

func TestACPFulfillmentAndRecordLimits(t *testing.T) {
	ctx := t.Context()
	shop := newACPTestShop(t, "KWD")
	shop.m.FulfillmentOptions = func() []object {
		return []object{{"type": "shipping", "id": "ground"}, {"type": "shipping", "id": "air"}}
	}
	shop.m.TotalsWithFulfillment = func(ctx context.Context, lines []ACPPricedItem, selected []ACPFulfillmentSelection) (ACPTotals, error) {
		total, err := shop.m.Totals(ctx, lines)
		if len(selected) > 0 && selected[0].OptionID == "air" {
			if selected[0].Type != "shipping" || len(selected[0].ItemIDs) != 1 || selected[0].ItemIDs[0] != "tea" {
				t.Fatal("missing selection details")
			}
			total.Shipping = 300
			total.Total += 300
		}
		return total, err
	}
	lines := make([]object, 501)
	for i := range lines {
		lines[i] = object{"id": "tea", "quantity": 1}
	}
	shop.request(ctx, "", "oversized-lines", object{"line_items": lines}, 400)
	shop.request(ctx, "", "oversized-record", object{"line_items": lines[:1], "metadata": object{"detail": strings.Repeat("x", 1<<20)}}, 400)
	if rows, err := shop.s.Store.List(ctx, "acp:session:"); err != nil || len(rows) != 0 {
		t.Fatal("persisted oversized checkout")
	}
	path := shop.start()
	option := func(kind, id, item string) object {
		return object{"type": kind, kind: object{"option_id": id, "item_ids": []string{item}}}
	}
	air := option("shipping", "air", "tea")
	for _, invalid := range [][]any{{"unknown"}, {air, air}, {option("pickup", "air", "tea")}, {option("shipping", "air", "missing")}} {
		shop.request(ctx, path, "bad", object{"selected_fulfillment_options": invalid}, 400)
	}
	r := shop.request(ctx, path, "air", object{"selected_fulfillment_options": []object{air}}, 200)
	if acpTotal(r) != 800 {
		t.Fatal("no repricing")
	}
	if rec, err := shop.s.Load(ctx, path[1:]); err != nil || rec.Revision != 2 {
		t.Fatalf("expected revision 2: %v %v", rec, err)
	}
	shop.request(ctx, path+"/complete", "pay", shop.credential(path), 200)
	total := shop.p.Dispatches()[0].Amount
	if total.Minor != 800 || total.Format.Decimals != 3 {
		t.Fatalf("wrong total: %v", total)
	}
}

type acpFaultStore struct {
	*state.MemoryStore
	releaseFailures int
}

func (s *acpFaultStore) CompareAndSet(ctx context.Context, k string, old, next any, ttl time.Duration) (bool, error) {
	if asObject(next)["status"] == "released" && s.releaseFailures > 0 {
		s.releaseFailures--
		return false, errors.New("temporary release failure")
	}
	return s.MemoryStore.CompareAndSet(ctx, k, old, next, ttl)
}

func TestACPLeaseRenewalAndRecovery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store := &acpFaultStore{MemoryStore: state.NewMemoryStore(), releaseFailures: 1}
		defer store.Dispose()
		ctx := t.Context()
		const key = "acp:mutation:test"
		claim := func() (context.Context, *acpLease) {
			c, l, err := claimACP(ctx, store, key, object{"active": true})
			if err != nil || l == nil {
				t.Fatalf("lease failed: %v", err)
			}
			return c, l
		}
		work, current := claim()
		time.Sleep(75 * time.Second)
		if err := ownsACP(work); err != nil {
			t.Fatal(err)
		}
		current.release()
		oldWork, old := claim()
		old.finish() // simulate a crashed process, no release
		time.Sleep(31 * time.Second)
		replacementWork, replacement := claim()
		defer replacement.release()
		if err := ownsACP(oldWork); err == nil {
			t.Fatal("stale ownership accepted")
		}
		old.release()
		if err := ownsACP(replacementWork); err != nil {
			t.Fatal("stale cleanup erased new owner")
		}
	})
}

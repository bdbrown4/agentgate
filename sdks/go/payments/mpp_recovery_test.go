package payments

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/state"
)

type testProofMethod struct {
	verify func(context.Context, object, object) (string, error)
	count  atomic.Int32
	safe   bool
}

func (s *testProofMethod) Capabilities() object {
	return object{"name": "local-proof", "idempotent": s.safe}
}
func (s *testProofMethod) Verify(ctx context.Context, c, p object) (string, error) {
	s.count.Add(1)
	if s.verify != nil {
		return s.verify(ctx, c, p)
	}
	return "fixture-reference", nil
}
func testMPP(t *testing.T, s state.Store, method MPPMethod, now func() time.Time) *MPP {
	t.Helper()
	m, e := NewMPP(MPPOptions{Store: s, Methods: []MPPMethod{method}, Realm: "review.example", ChallengeKey: "local-testing-key", DefaultMethod: "local-proof", Now: now})
	if e != nil {
		t.Fatal(e)
	}
	return m
}

var exampleUSD = Money{Minor: 175, Format: MoneyFormat{Code: "USD", Decimals: 2}}

func proof(t *testing.T, challenge any, p string) string {
	t.Helper()
	value, e := EncodeCredential(object{"challenge": challenge, "payload": object{"proof": p}})
	if e != nil {
		t.Fatal(e)
	}
	return value
}
func testCredential(t *testing.T, m *MPP, data object) (string, string) {
	t.Helper()
	c, e := m.Issue(data, MPPIssueOptions{})
	if e != nil {
		t.Fatal(e)
	}
	return proof(t, c, "verified"), asString(c["id"])
}
func requireMPPError(t *testing.T, e error, code string) {
	t.Helper()
	var result *MPPError
	if !errors.As(e, &result) || result.Code != code {
		t.Fatalf("expected %s, got %v", code, e)
	}
}

func TestPaymentVerifierRetry(t *testing.T) {
	for _, kind := range []string{"timeout", "panic", "unsafe", "refusal"} {
		t.Run(kind, func(t *testing.T) {
			store := state.NewMemoryStore()
			defer store.Dispose()
			verifier := &testProofMethod{safe: kind != "unsafe"}
			verifier.verify = func(ctx context.Context, c, p object) (string, error) {
				if verifier.count.Load() == 1 {
					switch kind {
					case "refusal":
						return "", &MPPError{Code: "verification_failed"}
					case "panic":
						panic("private details")
					default:
						return "", context.DeadlineExceeded
					}
				}
				return "reference", nil
			}
			m := testMPP(t, store, verifier, nil)
			args := object{"item": "local"}
			token, _ := testCredential(t, m, args)
			_, e := m.Verify(t.Context(), token, args, "")
			if kind == "refusal" {
				requireMPPError(t, e, "verification_failed")
				c, _ := DecodeCredential(token)
				token = proof(t, c["challenge"], "corrected")
			} else {
				requireMPPError(t, e, "in_progress")
				c, _ := DecodeCredential(token)
				_, e = m.Verify(t.Context(), proof(t, c["challenge"], "another"), args, "")
				if e == nil || verifier.count.Load() != 1 {
					t.Fatal("different proof reached verifier")
				}
			}
			if kind == "unsafe" {
				_, e = m.Verify(t.Context(), token, args, "")
				requireMPPError(t, e, "in_progress")
				if verifier.count.Load() != 1 {
					t.Fatal("ambiguous verification repeated")
				}
				return
			}
			var group sync.WaitGroup
			var winners atomic.Int32
			for range 8 {
				group.Go(func() {
					next, e := m.Verify(t.Context(), token, args, "")
					if e == nil && next["claim"] != nil {
						winners.Add(1)
					}
				})
			}
			group.Wait()
			if winners.Load() != 1 || verifier.count.Load() != 2 {
				t.Fatalf("retry winners=%v verifies=%v", winners.Load(), verifier.count.Load())
			}
		})
	}
}

type paymentFaultStore struct {
	state.Store
	fail      string
	left      atomic.Int32
	lostReply bool
}

func (s *paymentFaultStore) failHere(key string) bool {
	return strings.HasPrefix(key, "mpp:"+s.fail+":") && s.left.Add(-1) >= 0
}
func (s *paymentFaultStore) Set(ctx context.Context, key string, value any, ttl time.Duration) error {
	if s.failHere(key) {
		return errors.New("private write failure")
	}
	return s.Store.Set(ctx, key, value, ttl)
}
func (s *paymentFaultStore) Add(ctx context.Context, key string, value any, ttl time.Duration) (bool, error) {
	if s.failHere(key) {
		if s.lostReply {
			_, _ = s.Store.Add(ctx, key, value, ttl)
		}
		return false, errors.New("temporary fault")
	}
	return s.Store.Add(ctx, key, value, ttl)
}
func TestPaymentPersistenceFaults(t *testing.T) {
	for _, part := range []string{"payload", "used", "accepted", "outcome", "claim"} {
		t.Run(part, func(t *testing.T) {
			inner := state.NewMemoryStore()
			defer inner.Dispose()
			store := &paymentFaultStore{Store: inner, fail: part, lostReply: part == "used"}
			store.left.Store(1)
			method := &testProofMethod{}
			m := testMPP(t, store, method, nil)
			args := object{"edition": "test"}
			token, id := testCredential(t, m, args)
			v, e := m.Verify(t.Context(), token, args, "")
			if part == "payload" {
				if e == nil || method.count.Load() != 0 {
					t.Fatal("must not dispatch before proof is stored")
				}
				v, e = m.Verify(t.Context(), token, args, "")
			}
			if e != nil || method.count.Load() != 1 || v["claim"] == nil {
				t.Fatalf("verification failed %v", e)
			}
			if ok, e := m.Record(t.Context(), v, object{"result": "OK"}); e != nil || !ok {
				t.Fatal(ok, e)
			}
			row, e := m.Outcome(t.Context(), id)
			if e != nil || row["status"] != "delivered" {
				t.Fatal(row, e)
			}
		})
	}
}
func TestAbandonedPreparationKeepsBoundProof(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store := state.NewMemoryStore()
		defer store.Dispose()
		m := testMPP(t, store, &testProofMethod{}, nil)
		ctx := t.Context()
		key := "mpp:used:fixture"
		payload := "mpp:payload:fixture"
		err := store.Set(ctx, key, object{"owner": "former", "proof": "A", "status": "preparing"}, proofLease)
		if err != nil {
			t.Fatal(err)
		}
		if err := store.Set(ctx, payload, "A", m.retention); err != nil {
			t.Fatal(err)
		}
		time.Sleep(proofLease + time.Second)
		expires := time.Now().Add(time.Minute)
		if ok, _ := m.reserve(ctx, "fixture", "B", expires); ok {
			t.Fatal("replaced proof")
		}
		if got, _ := store.Get(ctx, payload); got != "A" {
			t.Fatal(got)
		}
		if ok, err := m.reserve(ctx, "fixture", "A", expires); !ok || err != nil {
			t.Fatal(ok, err)
		}
	})
}

func TestProofExpiryCanOnlyRecoverPayment(t *testing.T) {
	store := state.NewMemoryStore()
	defer store.Dispose()
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	method := &testProofMethod{}
	m := testMPP(t, store, method, func() time.Time { return now })
	args := object{"edition": "today"}
	paid, id := testCredential(t, m, args)
	unpaid, _ := testCredential(t, m, args)
	v, e := m.Verify(t.Context(), paid, args, "")
	if e != nil {
		t.Fatal(e)
	}
	if ok, e := m.Record(t.Context(), v, object{"a": "b"}); !ok || e != nil {
		t.Fatal(e)
	}
	now = now.Add(10 * time.Minute)
	_, e = m.Verify(t.Context(), unpaid, args, "")
	requireMPPError(t, e, "expired")
	replay, e := m.Verify(t.Context(), paid, args, "")
	if e != nil || replay["receipt"] == nil || replay["claim"] != nil || method.count.Load() != 1 {
		t.Fatal(id, e)
	}
	c, _ := DecodeCredential(paid)
	if _, e = m.Verify(t.Context(), proof(t, c["challenge"], "changed"), args, ""); e == nil {
		t.Fatal("replayed a different proof")
	}
}
func mppRequest(ctx context.Context, endpoint string, credential string) *http.Request {
	r := httptest.NewRequestWithContext(ctx, "GET", endpoint, nil)
	if credential != "" {
		r.Header.Set("Authorization", "Payment "+credential)
	}
	return r
}
func TestMPPHTTPDisconnectAndBinaryReplay(t *testing.T) {
	for _, phase := range []string{"verify", "fulfill"} {
		t.Run(phase, func(t *testing.T) {
			inner := state.NewMemoryStore()
			defer inner.Dispose()
			request, cancel := context.WithCancel(t.Context())
			defer cancel()
			method := &testProofMethod{verify: func(ctx context.Context, _ object, _ object) (string, error) {
				if phase == "verify" {
					cancel()
				}
				return "paid", ctx.Err()
			}}
			m := testMPP(t, inner, method, nil)
			body := []byte{0xff, 0, 0x80, 0x30}
			deliveries := 0
			resource := MPPResource{Price: exampleUSD, MPP: m, Deliver: func(r *http.Request, d MPPDelivery) (*http.Response, error) {
				deliveries++
				if phase == "fulfill" {
					cancel()
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(body))}, r.Context().Err()
			}}
			guest := ag.Principal{Anonymous: true}
			first := httptest.NewRecorder()
			resource.http(first, mppRequest(t.Context(), "https://local.test/data", ""), guest)
			challenge := first.Header().Get("WWW-Authenticate")
			if !strings.Contains(challenge, "1.75 USD") {
				t.Fatal(challenge)
			}
			token := proof(t, challenge, "verified")
			w := httptest.NewRecorder()
			resource.http(w, mppRequest(request, "https://local.test/data", token), guest)
			replay := httptest.NewRecorder()
			resource.http(replay, mppRequest(t.Context(), "https://local.test/data", token), guest)
			if method.count.Load() != 1 || deliveries != 1 || replay.Code != 200 || !bytes.Equal(replay.Body.Bytes(), body) || replay.Header().Get("Payment-Receipt") == "" {
				t.Fatalf("response %d %q; charges %d deliveries %d", replay.Code, replay.Body.Bytes(), method.count.Load(), deliveries)
			}
		})
	}
}
func TestMPPToolTimeoutAndBoundedChallenge(t *testing.T) {
	inner := state.NewMemoryStore()
	defer inner.Dispose()
	method := &testProofMethod{}
	m := testMPP(t, inner, method, nil)
	g, e := ag.New(ag.Options{Name: "Local", URL: "https://local.test"})
	if e != nil {
		t.Fatal(e)
	}
	var deliveries atomic.Int32
	resume := make(chan struct{})
	finished := make(chan struct{})
	resource := MPPResource{MPP: m, Price: exampleUSD, Path: "/data", Deliver: func(*http.Request, MPPDelivery) (*http.Response, error) { return nil, errors.New("unused") },
		MCPTool: &MPPTool{Name: "paid", TimeoutMS: 100, Deliver: func(ctx context.Context, _ object, _ MPPDelivery) (object, error) {
			deliveries.Add(1)
			<-resume
			defer close(finished)
			return object{"structuredContent": object{"delivered": true}}, ctx.Err()
		}}}
	if e = MountMPP(g, resource); e != nil {
		t.Fatal(e)
	}
	args := object{"q": strings.Repeat("abc", 22000)}
	call := func(token string) object {
		t.Helper()
		data, e := json.Marshal(object{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": object{"name": "paid", "arguments": args, "_meta": object{"org.paymentauth/credential": token}}})
		if e != nil {
			t.Fatal(e)
		}
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "https://local.test/mcp", bytes.NewReader(data))
		r.Header.Set("Content-Type", "application/json")
		g.ServeHTTP(w, r)
		var out object
		if e := json.Unmarshal(w.Body.Bytes(), &out); e != nil {
			t.Fatal(w.Code, e)
		}
		return out
	}
	initial := call("")
	challenge := asString(asObject(asObject(initial["error"])["data"])["challenge"])
	if len(challenge) == 0 || len(challenge) > 1024 || !strings.Contains(challenge, "1.75 USD") {
		t.Fatal("unexpected challenge length", len(challenge))
	}
	token := proof(t, challenge, "verified")
	first := call(token)
	if asObject(first["result"])["isError"] != true || deliveries.Load() != 1 {
		t.Fatalf("no elapsed timeout %v", first)
	}
	inFlight := call(token)
	data := asObject(asObject(inFlight["error"])["data"])
	if data["receipt"] == nil || data["challenge"] != nil {
		t.Fatal(data)
	}
	close(resume)
	select {
	case <-finished:
	case <-time.After(2 * time.Second):
		t.Fatal("hung delivery")
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		replay := call(token)
		if asObject(asObject(replay["result"])["structuredContent"])["delivered"] == true {
			result, _ := json.Marshal(replay["result"])
			if !strings.Contains(string(result), "1.75 USD") {
				t.Fatal("incorrect display units", string(result))
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal(replay)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if method.count.Load() != 1 || deliveries.Load() != 1 {
		t.Fatal("repeated charge or delivery")
	}
}
func TestSandboxExplicitOptIn(t *testing.T) {
	t.Setenv("AGENTGATE_ALLOW_SANDBOX", "")
	t.Setenv("NODE_ENV", "")
	if _, e := NewSandboxMPPMethod(""); e == nil {
		t.Fatal("unguarded sandbox proof verifier")
	}
	if _, e := NewSandboxMPPMethod("isolated test credential"); e == nil {
		t.Fatal("a test secret alone cannot enable the sandbox")
	}
	if _, e := NewSandboxACPMerchant(SandboxACPOptions{}); e == nil {
		t.Fatal("unguarded simulated orders")
	}
	if result, _ := NewSandboxMethod().Dispatch(t.Context(), DispatchInput{}); result.OK {
		t.Fatal("unguarded payment")
	}
	t.Setenv("AGENTGATE_ALLOW_SANDBOX", "1")
	if _, e := NewSandboxMPPMethod(""); e != nil {
		t.Fatal(e)
	}
	t.Setenv("NODE_ENV", "production")
	if _, e := NewSandboxMPPMethod(""); e == nil {
		t.Fatal("sandbox enabled in production")
	}
}

func TestLongDeliveryRetainsProofAndOutcome(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store := state.NewMemoryStore()
		defer store.Dispose()
		method := &testProofMethod{}
		m := testMPP(t, store, method, nil)
		resource := MPPResource{MPP: m}
		args := object{"edition": "today"}
		token, _ := testCredential(t, m, args)
		v, e := m.Verify(t.Context(), token, args, "")
		if e != nil {
			t.Fatal(e)
		}
		status, _ := resource.fulfill(t.Context(), v, func(MPPDelivery) (object, error) {
			time.Sleep(8 * time.Minute)
			return object{"delivery": "complete"}, nil
		})
		if status != "delivered" {
			t.Fatal(status)
		}
		replay, e := m.Verify(t.Context(), token, args, "")
		if e != nil || replay["receipt"] == nil || replay["claim"] != nil || method.count.Load() != 1 {
			t.Fatal(replay, e)
		}
	})
}

func TestUncertainProofDoesNotSolicitAnotherPayment(t *testing.T) {
	for _, mode := range []string{"provider", "accepted", "outcome"} {
		t.Run(mode, func(t *testing.T) {
			inner := state.NewMemoryStore()
			defer inner.Dispose()
			store := &paymentFaultStore{Store: inner, fail: mode}
			store.left.Store(20)
			verifier := &testProofMethod{}
			if mode == "provider" {
				verifier.verify = func(context.Context, object, object) (string, error) { return "", context.DeadlineExceeded }
			}
			m := testMPP(t, store, verifier, nil)
			res := MPPResource{MPP: m, Price: exampleUSD}
			guest := ag.Principal{Anonymous: true}
			url := "https://local.test/data"
			first := httptest.NewRecorder()
			res.http(first, mppRequest(t.Context(), url, ""), guest)
			w := httptest.NewRecorder()
			res.http(w, mppRequest(t.Context(), url, proof(t, first.Header().Get("WWW-Authenticate"), "verified")), guest)
			if w.Code != 402 || w.Header().Get("WWW-Authenticate") != "" || !strings.Contains(w.Body.String(), "in_progress") || strings.Contains(w.Body.String(), "challenge") {
				t.Fatal(w.Code, w.Body)
			}
			if mode != "provider" && w.Header().Get("Payment-Receipt") == "" {
				t.Fatal("missing receipt")
			}
		})
	}
}
func TestMPPInputAndAuthGuards(t *testing.T) {
	store := state.NewMemoryStore()
	defer store.Dispose()
	if _, e := NewMPP(MPPOptions{Store: store, ChallengeKey: "fixture", Realm: "x|y", Methods: []MPPMethod{&testProofMethod{}}, DefaultMethod: "local-proof"}); e == nil {
		t.Fatal("invalid delimiter accepted")
	}
	if q := paymentQuery("x=a'b%2f&x=é+<x>"); q != "?x=a%27b%2f&x=%C3%A9+%3Cx%3E" {
		t.Fatal(q)
	}
	method := &testProofMethod{}
	m := testMPP(t, store, method, nil)
	g, e := ag.New(ag.Options{Name: "Local", URL: "https://local.test", Verify: func(context.Context, string, *http.Request) (*ag.Principal, error) { return nil, nil }})
	if e != nil {
		t.Fatal(e)
	}
	resource := MPPResource{MPP: m, Price: exampleUSD, Path: "/data", Deliver: func(*http.Request, MPPDelivery) (*http.Response, error) { return nil, errors.New("unused") }, MCPTool: &MPPTool{Name: "paid", Deliver: func(context.Context, object, MPPDelivery) (object, error) { return nil, errors.New("unused") }}}
	if e = MountMPP(g, resource); e != nil {
		t.Fatal(e)
	}
	w := httptest.NewRecorder()
	g.ServeHTTP(w, mppRequest(t.Context(), "https://local.test/data", ""))
	if w.Code != 401 || strings.Contains(w.Body.String(), "challenge") {
		t.Fatal(w.Code, w.Body)
	}
	post := httptest.NewRequest("POST", "https://local.test/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"paid"}}`))
	post.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	g.ServeHTTP(w, post)
	if !strings.Contains(w.Body.String(), "\"code\":-32001") || strings.Contains(w.Body.String(), "challenge") || method.count.Load() != 0 {
		t.Fatal(w.Code, w.Body)
	}
	pre := httptest.NewRequest("OPTIONS", "https://local.test/data", nil)
	w = httptest.NewRecorder()
	g.ServeHTTP(w, pre)
	if !strings.Contains(w.Header().Get("Access-Control-Allow-Headers"), "payment-authorization") {
		t.Fatal(w.Header())
	}
	expose := w.Header().Get("Access-Control-Expose-Headers")
	if !strings.Contains(expose, "www-authenticate") || !strings.Contains(expose, "payment-receipt") {
		t.Fatal(w.Header())
	}
}

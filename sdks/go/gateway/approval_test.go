package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

type approvalInterruption struct {
	state.Store
	cancel      context.CancelFunc
	failRelease bool
}

func (s *approvalInterruption) Add(ctx context.Context, k string, v any, ttl time.Duration) (bool, error) {
	ok, err := s.Store.Add(ctx, k, v, ttl)
	if strings.HasPrefix(k, "approval-pending:") && s.cancel != nil {
		s.cancel()
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
	}
	return ok, err
}
func (s *approvalInterruption) CompareAndSet(ctx context.Context, k string, prev, value any, ttl time.Duration) (bool, error) {
	if s.failRelease && strings.HasPrefix(k, "approval-pending:") {
		return false, errors.New("fixture slot cleanup fault")
	}
	return s.Store.CompareAndSet(ctx, k, prev, value, ttl)
}
func TestApprovalAndOperationIntegerBinding(t *testing.T) {
	gate, err := NewApprovalGate(ApprovalOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range []int64{1 << 53, 1<<53 + 1, -1<<53 - 1} {
		if _, err = gate.Check(t.Context(), agentAlice, "buy", Object{"id": n}, ApprovalCheck{}); err == nil {
			t.Fatal("unsafe approval", n)
		}
	}
	if _, err = HashArguments(Object{"id": int64(1<<53 + 1)}); err == nil {
		t.Fatal("rounded operation identity")
	}
	if _, err = HashArguments(Object{"large": 1e20}); err != nil {
		t.Fatal(err)
	}
}

func TestApprovalReservationSurvivesDisconnect(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	inner := state.NewMemoryStore()
	defer inner.Dispose()
	store := &approvalInterruption{Store: inner, cancel: cancel}
	var events []Object
	gate, err := NewApprovalGate(ApprovalOptions{Store: store, PendingLimit: 1, Require: []string{"listed"}, Required: func(name string, _ Principal) bool { return name == "matched" }, OnEvent: func(e Object) { events = append(events, e) }})
	if err != nil {
		t.Fatal(err)
	}
	if !gate.IsRequired("listed", agentAlice) || !gate.IsRequired("matched", agentAlice) || gate.IsRequired("other", agentAlice) {
		t.Fatal("policy lost")
	}
	out, err := gate.Check(ctx, agentAlice, "listed", Object{}, ApprovalCheck{})
	if err != nil || out.Kind != "pending" || ctx.Err() == nil {
		t.Fatal(out, err)
	}
	next, err := gate.Check(t.Context(), agentAlice, "listed", Object{}, ApprovalCheck{})
	if err != nil || out.ID != next.ID {
		t.Fatal("orphaned slot", next, err)
	}
	store.failRelease = true
	decided, err := gate.Decide(t.Context(), out.ID, "approve", &Principal{ID: "reviewer"})
	if err != nil || decided["status"] != "granted" || len(events) != 1 || events[0]["ok"] != true {
		t.Fatal(decided, err, events)
	}
}

func TestApprovalReviewerAndOriginBinding(t *testing.T) {
	gate, err := NewApprovalGate(ApprovalOptions{
		Require: []string{"reserve"}, SeparateRequester: true,
		Describe: func(string, any) string { return "Handle a\u202eb loaf" },
		AuthenticateApprover: func(r *http.Request, _ Object) (*Principal, error) {
			p := &Principal{ID: r.Header.Get("X-Reviewer"), Tenant: "east"}
			if p.ID == "foreign" {
				p.Tenant = "west"
			}
			return p, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	g, err := New(Options{Name: "Local", URL: "https://local.test", Approvals: gate})
	if err != nil {
		t.Fatal(err)
	}
	c := &Call{Context: t.Context(), Principal: agentAlice, Capabilities: Object{"elicitation": Object{}}}
	args := Object{"note": "Crème & <é> \u200bfile"}
	out, err := gate.Authorize(c, Object{"name": "reserve"}, args, Object{}, true)
	if err != nil {
		t.Fatal(err)
	}
	text := str(obj(obj(obj(out["inputRequests"])["approval"])["params"])["message"])
	if !strings.Contains(text, "Crème & <é>") || !strings.Contains(text, `\u200b`) {
		t.Fatal(text)
	}
	pending, err := gate.Check(t.Context(), agentAlice, "reserve", args, ApprovalCheck{})
	if err != nil {
		t.Fatal(err)
	}
	request := func(reviewer, token, origin, site string, expected int) string {
		t.Helper()
		method, body := "GET", ""
		if token != "" {
			method = "POST"
			body = url.Values{"csrf": {token}, "decision": {"approve"}}.Encode()
		}
		r := httptest.NewRequest(method, pending.URL, strings.NewReader(body))
		r.Header.Set("X-Reviewer", reviewer)
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if site != "" {
			r.Header.Set("Sec-Fetch-Site", site)
		}
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != expected {
			t.Fatal(w.Code, w.Body)
		}
		return w.Body.String()
	}
	request("foreign", "", "", "", 404)
	page := request("first", "", "", "", 200)
	if strings.ContainsAny(page, "\u200b\u202e") || !strings.Contains(page, `\u202e`) || !strings.Contains(page, "Crème &amp; &lt;é&gt;") {
		t.Fatal(page)
	}
	find := regexp.MustCompile(`name="csrf" value="([^"]+)"`)
	first, second := find.FindStringSubmatch(page)[1], find.FindStringSubmatch(request("second", "", "", "", 200))[1]
	if first == second {
		t.Fatal("token shared")
	}
	request("second", first, "", "", 403)
	request("second", second, "https://other.test", "", 403)
	request("second", second, "", "cross-site", 403)
	request("second", second, "", "same-site", 403)
	request("second", second, "https://local.test", "same-origin", 200)
	row, err := gate.Get(t.Context(), pending.ID)
	if err != nil || row["approverId"] != "second" || obj(row["args"])["note"] != args["note"] {
		t.Fatal(row, err)
	}
}

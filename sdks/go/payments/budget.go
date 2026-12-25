package payments

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

// SpendLimit is shared by all principals in a store. Nil permits unlimited spend.
type SpendLimit struct {
	Currency      string `json:"currency"`
	Decimals      int    `json:"decimals"`
	PerOperation  *int64 `json:"perOperation,omitempty"`
	PerWindow     *int64 `json:"perWindow,omitempty"`
	WindowSeconds int64  `json:"windowSeconds,omitempty"`
}
type Reservation struct {
	ID          string `json:"id"`
	PrincipalID string `json:"principalId"`
	OperationID string `json:"operationId"`
	Amount      Money  `json:"amount"`
	State       string `json:"state"`
	CreatedAt   string `json:"createdAt"`
	ExpiresAt   string `json:"expiresAt"`
	SettledAt   string `json:"settledAt,omitempty"`
}
type Hold struct {
	ID          string `json:"id"`
	PrincipalID string `json:"principalId"`
	OperationID string `json:"operationId"`
	Amount      Money  `json:"amount"`
	TTLSeconds  int64  `json:"ttlSeconds,omitempty"`
}
type SpendBudget struct {
	Store                       state.Store
	Limits                      []SpendLimit
	Prefix                      string
	Now                         func() time.Time
	AllowUnconfiguredCurrencies bool
}
type BudgetExceededError struct{ Reason string }

func (e *BudgetExceededError) Error() string { return e.Reason }
func limited(s string, a ...any) error       { return &BudgetExceededError{fmt.Sprintf(s, a...)} }

var ErrBudgetTransition = errors.New("reservation is missing or already closed")

func instant(now func() time.Time) time.Time {
	if now != nil {
		return now().UTC()
	}
	return time.Now().UTC()
}
func stamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
func (b *SpendBudget) prefix() string {
	if b.Prefix != "" {
		return b.Prefix
	}
	return "payments:budget:"
}
func (b *SpendBudget) key(id string) string       { return b.prefix() + "reservation:" + id }
func (b *SpendBudget) liveKey(code string) string { return b.prefix() + "live:" + code }
func (b *SpendBudget) limit(code string) (SpendLimit, error) {
	l := SpendLimit{Currency: code, Decimals: -1}
	for _, v := range b.Limits {
		if v.Currency != code {
			continue
		}
		if l.Decimals >= 0 || v.Decimals < 0 || v.Decimals > 18 || v.WindowSeconds < 0 || v.WindowSeconds > 9_000_000_000 {
			return l, errors.New("invalid or duplicate spend limit")
		}
		for _, p := range []*int64{v.PerOperation, v.PerWindow} {
			if p != nil && (*p < 0 || *p > MaxMinor) {
				return l, errors.New("invalid limit")
			}
		}
		l = v
	}
	if l.Decimals < 0 && len(b.Limits) > 0 && !b.AllowUnconfiguredCurrencies {
		return l, limited("No budget is configured for %s; add a limit or set allowUnconfiguredCurrencies", code)
	}
	if l.WindowSeconds == 0 {
		l.WindowSeconds = 86400
	}
	return l, nil
}
func (b *SpendBudget) index(ctx context.Context, code, id string) ([]string, error) {
	key := b.liveKey(code)
	for range 12 {
		raw, err := b.Store.Get(ctx, key)
		if err != nil {
			return nil, err
		}
		ids := []string{}
		if raw == nil {
			prefix := b.key("")
			keys, e := b.Store.List(ctx, prefix)
			if e != nil {
				return nil, e
			}
			for _, k := range keys {
				if !strings.HasSuffix(k, ":lock") {
					ids = append(ids, strings.TrimPrefix(k, prefix))
				}
			}
		} else {
			if err = decode(raw, &ids); err != nil {
				return nil, err
			}
			if id == "" || slices.Contains(ids, id) {
				return ids, nil
			}
		}
		if id != "" && !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
		var won bool
		if raw == nil {
			won, err = b.Store.Add(ctx, key, ids, 0)
		} else {
			won, err = b.Store.CompareAndSet(ctx, key, raw, ids, 0)
		}
		if err != nil || won {
			return ids, err
		}
	}
	return nil, limited("Could not record reservation %s in the live index", id)
}
func (b *SpendBudget) get(ctx context.Context, id string) (*Reservation, error) {
	raw, e := b.Store.Get(ctx, b.key(id))
	if e != nil || raw == nil {
		return nil, e
	}
	var v Reservation
	if err := decode(raw, &v); err != nil {
		return nil, err
	}
	return &v, nil
}
func (b *SpendBudget) live(ctx context.Context, code string) (int64, string, error) {
	l, err := b.limit(code)
	if err != nil {
		return 0, "", err
	}
	ids, err := b.index(ctx, code, "")
	if err != nil {
		return 0, "", err
	}
	start := stamp(time.Unix(instant(b.Now).Unix()/l.WindowSeconds*l.WindowSeconds, 0))
	keep := []string{}
	var last, order string
	var total int64
	for _, id := range ids {
		v, e := b.get(ctx, id)
		if e != nil {
			return 0, "", e
		}
		if v == nil || v.Amount.Format.Code != code || v.State == "released" || v.State == "settled" && v.SettledAt != "" && v.SettledAt < start {
			continue
		}
		keep = append(keep, id)
		if total > MaxMinor-v.Amount.Minor {
			return 0, "", limited("budget sum exceeds safe range")
		}
		total += v.Amount.Minor
		if s := v.CreatedAt + ":" + id; s > order {
			order = s
			last = id
		}
	}
	if len(keep) != len(ids) {
		_, err = b.Store.CompareAndSet(ctx, b.liveKey(code), ids, keep, 0)
	}
	return total, last, err
}

// Reserve books one hold and checks the active window. It never calls a processor.
func (b *SpendBudget) Reserve(ctx context.Context, h Hold) (*Reservation, error) {
	a, err := AssertMoney(h.Amount, false, nil)
	if err != nil {
		return nil, err
	}
	code := a.Format.Code
	l, err := b.limit(code)
	if err != nil {
		return nil, err
	}
	if l.Decimals >= 0 && l.Decimals != a.Format.Decimals {
		return nil, limited("Budget for %s is configured with %d decimals, amount has %d", code, l.Decimals, a.Format.Decimals)
	}
	if l.PerOperation != nil && a.Minor > *l.PerOperation {
		return nil, limited("Amount %d exceeds the per-operation cap %d %s", a.Minor, *l.PerOperation, code)
	}
	if h.ID == "" || h.PrincipalID == "" || h.OperationID == "" || h.TTLSeconds < 0 || h.TTLSeconds > 9_000_000_000 {
		return nil, errors.New("invalid reservation")
	}
	if h.TTLSeconds == 0 {
		h.TTLSeconds = 900
	}
	replay := func(v *Reservation) (*Reservation, error) {
		if v.Amount != a || v.PrincipalID != h.PrincipalID || v.OperationID != h.OperationID {
			return nil, limited("Reservation %s already exists with different terms", h.ID)
		}
		return v, nil
	}
	if v, e := b.get(ctx, h.ID); e != nil {
		return nil, e
	} else if v != nil {
		return replay(v)
	}
	key := b.key(h.ID)
	lock := key + ":lock"
	seq, err := b.Store.Incr(ctx, lock, 10*time.Second)
	if err != nil {
		return nil, err
	}
	if seq == 1 {
		defer b.Store.Delete(context.WithoutCancel(ctx), lock)
	}
	if v, e := b.get(ctx, h.ID); e != nil {
		return nil, e
	} else if v != nil {
		return replay(v)
	}
	if seq != 1 {
		return nil, limited("Reservation %s is being created by another worker", h.ID)
	}
	at := instant(b.Now)
	ttl := time.Duration(h.TTLSeconds) * time.Second
	v := &Reservation{ID: h.ID, OperationID: h.OperationID, PrincipalID: h.PrincipalID, Amount: a, State: "held", CreatedAt: stamp(at), ExpiresAt: stamp(at.Add(ttl))}
	if err = b.Store.Set(ctx, key, v, ttl+time.Minute); err != nil {
		return nil, err
	}
	_, err = b.index(ctx, code, h.ID)
	if err == nil && l.PerWindow != nil {
		for i := 0; i < 3; i++ {
			var total int64
			var last string
			total, last, err = b.live(ctx, code)
			if err != nil || total <= *l.PerWindow {
				break
			}
			if last != h.ID || i == 2 {
				err = limited("Window cap %d %s would be exceeded (%d held)", *l.PerWindow, code, total)
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	if err != nil {
		_, _ = b.Release(context.WithoutCancel(ctx), h.ID)
		return nil, err
	}
	return v, nil
}
func (b *SpendBudget) WindowTotal(ctx context.Context, code string) (int64, error) {
	n, _, e := b.live(ctx, code)
	return n, e
}
func (b *SpendBudget) Remaining(ctx context.Context, code string) (*Money, error) {
	l, e := b.limit(code)
	if e != nil || l.PerWindow == nil {
		return nil, e
	}
	n, e := b.WindowTotal(ctx, code)
	if e != nil {
		return nil, e
	}
	v, e := NewMoney(max(0, *l.PerWindow-n), MoneyFormat{Code: code, Decimals: l.Decimals})
	return &v, e
}
func (b *SpendBudget) Reconcile(ctx context.Context, id, outcome string) (*Reservation, error) {
	if outcome != "settled" && outcome != "released" {
		return nil, ErrBudgetTransition
	}
	for range 5 {
		v, e := b.get(ctx, id)
		if e != nil {
			return nil, e
		}
		if v == nil || v.State != "held" {
			return nil, ErrBudgetTransition
		}
		next := *v
		next.State = outcome
		var ttl time.Duration
		if outcome == "settled" {
			l, e := b.limit(v.Amount.Format.Code)
			if e != nil {
				return nil, e
			}
			now := instant(b.Now)
			next.SettledAt = stamp(now)
			ttl = time.Duration(l.WindowSeconds-now.Unix()%l.WindowSeconds+60) * time.Second
		}
		won, e := b.Store.CompareAndSet(ctx, b.key(id), v, &next, ttl)
		if e != nil {
			return nil, e
		}
		if won {
			return &next, nil
		}
	}
	return nil, errors.New("reservation changed concurrently")
}
func (b *SpendBudget) Release(ctx context.Context, id string) (*Reservation, error) {
	return b.Reconcile(ctx, id, "released")
}
func (b *SpendBudget) Settle(ctx context.Context, id string) (*Reservation, error) {
	return b.Reconcile(ctx, id, "settled")
}
func Total(amounts []Money) (*Money, error) {
	if len(amounts) == 0 {
		return nil, nil
	}
	sum := Money{Format: amounts[0].Format}
	var err error
	for _, a := range amounts {
		sum, err = AddMoney(sum, a)
		if err != nil {
			return nil, err
		}
	}
	return &sum, nil
}

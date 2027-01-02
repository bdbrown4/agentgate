package payments

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
	"github.com/bdbrown4/agentgate/sdks/go/state"
	"github.com/google/uuid"
)

// SpendLimit is shared by all principals in a store. Nil permits unlimited spend.
type SpendLimit struct {
	Currency      string `json:"currency"`
	Decimals      int    `json:"decimals"`
	PerOperation  *int64 `json:"perOperation,omitempty"`
	PerWindow     *int64 `json:"perWindow,omitempty"`
	WindowSeconds int64  `json:"windowSeconds,omitempty"`
}

// UnmarshalJSON treats a missing cap as intentional. Refuse ambiguous or
// unknown fields so a misspelled cap cannot silently remove a spending limit.
func (l *SpendLimit) UnmarshalJSON(data []byte) error {
	fields, err := jsonwire.StrictObject(data)
	if err != nil || fields["currency"] == nil || fields["decimals"] == nil {
		return errors.New("spend limit requires an unambiguous currency and decimals")
	}
	for key, value := range fields {
		switch key {
		case "currency", "decimals", "perOperation", "perWindow", "windowSeconds":
			if value == nil {
				return errors.New("omit an unconfigured spend limit option instead of using null")
			}
		default:
			return errors.New("unknown spend limit option")
		}
	}
	// Decode the original numbers as integers, without a float conversion.
	type wire SpendLimit
	var next wire
	if err := json.Unmarshal(data, &next); err != nil {
		return err
	}
	if fields["windowSeconds"] != nil && next.WindowSeconds == 0 {
		return errors.New("spend limit windowSeconds must be positive")
	}
	if err := SpendLimit(next).validate(); err != nil {
		return err
	}
	*l = SpendLimit(next)
	return nil
}

func (l SpendLimit) validate() error {
	if _, err := NewMoneyFormat(l.Currency, l.Decimals, ""); err != nil || l.WindowSeconds < 0 || l.WindowSeconds > 9_000_000_000 {
		return errors.New("invalid spend limit currency or window")
	}
	for _, cap := range []*int64{l.PerOperation, l.PerWindow} {
		if cap != nil && (*cap < 0 || *cap > MaxMinor) {
			return errors.New("invalid spend limit cap")
		}
	}
	return nil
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

func (h Hold) matches(r *Reservation) bool {
	return r.ID == h.ID && r.OperationID == h.OperationID && r.PrincipalID == h.PrincipalID && r.Amount == h.Amount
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

// ErrBudgetBusy is a transient ownership or storage conflict, never evidence
// that a caller exceeded the merchant's spending limit.
var ErrBudgetBusy = errors.New("budget reservation is busy")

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
		if l.Decimals >= 0 {
			return l, errors.New("duplicate spend limit")
		}
		if err := v.validate(); err != nil {
			return l, err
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
	limit, err := b.limit(code)
	if err != nil {
		return nil, err
	}
	key := b.liveKey(code)
	deadline := time.Now().Add(3 * time.Second)
	for {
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
		// Bound the index to one UTC window (at most a day), rebuilding it
		// from the reservations on expiry. Pruning missing IDs from a stale
		// batch read could erase a concurrently restored or confirmed hold.
		period := min(limit.WindowSeconds, int64(86400))
		ttl := time.Duration(period-instant(b.Now).Unix()%period) * time.Second
		var won bool
		if raw == nil {
			won, err = b.Store.Add(ctx, key, ids, ttl)
		} else {
			won, err = b.Store.CompareAndSet(ctx, key, raw, ids, ttl)
		}
		if err != nil || won {
			return ids, err
		}
		if time.Now().After(deadline) {
			return nil, ErrBudgetBusy
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Duration(1+rand.IntN(8)) * time.Millisecond):
		}
	}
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
	var ids []string
	if l.PerWindow == nil {
		keys, e := b.Store.List(ctx, b.key(""))
		if e != nil {
			return 0, "", e
		}
		for _, k := range keys {
			if !strings.HasSuffix(k, ":lock") {
				ids = append(ids, strings.TrimPrefix(k, b.key("")))
			}
		}
	} else {
		ids, err = b.index(ctx, code, "")
	}
	if err != nil {
		return 0, "", err
	}
	start := stamp(time.Unix(instant(b.Now).Unix()/l.WindowSeconds*l.WindowSeconds, 0))
	var last, order string
	var total int64
	keys := make([]string, len(ids))
	for i, id := range ids {
		keys[i] = b.key(id)
	}
	rows, err := state.GetMany(ctx, b.Store, keys)
	if err != nil {
		return 0, "", err
	}
	for i, id := range ids {
		row := rows[keys[i]]
		if row == nil {
			continue
		}
		var v Reservation
		if e := decode(row, &v); e != nil {
			return 0, "", e
		}
		if v.Amount.Format.Code != code || v.State == "settled" && v.SettledAt != "" && v.SettledAt < start {
			continue
		}
		if v.State == "released" {
			continue
		}
		if total > MaxMinor-v.Amount.Minor {
			return 0, "", limited("budget sum exceeds safe range")
		}
		total += v.Amount.Minor
		if s := v.CreatedAt + ":" + id; s > order {
			order = s
			last = id
		}
	}
	return total, last, err
}

func (b *SpendBudget) acquire(ctx context.Context, key string) (object, error) {
	claim := object{"owner": uuid.NewString()}
	const ttl = 10 * time.Second
	won, err := b.Store.Add(ctx, key, claim, ttl)
	if won && err == nil {
		return claim, nil
	}
	old, check := b.Store.Get(ctx, key)
	if check != nil {
		return nil, check
	}
	if asObject(old)["owner"] == claim["owner"] {
		return claim, nil
	}
	if err != nil {
		return nil, err
	}
	if asObject(old)["status"] == "released" {
		won, err = b.Store.CompareAndSet(ctx, key, old, claim, ttl)
		if won && err == nil {
			return claim, nil
		}
		current, check := b.Store.Get(ctx, key)
		if check != nil {
			return nil, check
		}
		if asObject(current)["owner"] == claim["owner"] {
			return claim, nil
		}
		if err != nil {
			return nil, err
		}
	}
	return nil, ErrBudgetBusy
}

func (b *SpendBudget) checkLease(ctx context.Context, key string, claim object) error {
	current, err := b.Store.Get(ctx, key)
	if err != nil {
		return err
	}
	if asObject(current)["owner"] != claim["owner"] {
		return ErrBudgetBusy
	}
	return nil
}

// Reserve books one hold and checks the active window. It never calls a processor.
func (b *SpendBudget) Reserve(ctx context.Context, h Hold) (reserved *Reservation, result error) {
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
		return nil, limited("Amount %s exceeds the per-operation cap %s", FormatMoney(a), FormatMoney(Money{*l.PerOperation, a.Format}))
	}
	if h.ID == "" || h.PrincipalID == "" || h.OperationID == "" || h.TTLSeconds < 0 || h.TTLSeconds > 9_000_000_000 {
		return nil, errors.New("invalid reservation")
	}
	if h.TTLSeconds == 0 {
		h.TTLSeconds = 900
	}
	key := b.key(h.ID)
	lock := key + ":lock"
	owner, err := b.acquire(ctx, lock)
	if err != nil {
		return nil, err
	}
	defer func() {
		finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancel()
		ok, e := b.Store.CompareAndSet(finish, lock, owner, object{"status": "released"}, time.Second)
		if !ok || e != nil {
			reserved = nil
			result = errors.Join(ErrBudgetBusy, e)
		}
	}()
	v, err := b.get(ctx, h.ID)
	if err != nil {
		return nil, err
	}
	if v != nil {
		if !h.matches(v) {
			return nil, limited("Reservation %s already exists with different terms", h.ID)
		}
		if v.State == "settled" {
			return v, nil
		}
		if v.State != "held" && v.State != "released" {
			return nil, ErrBudgetTransition
		}
	}
	at := instant(b.Now)
	ttl := time.Duration(h.TTLSeconds) * time.Second
	if v == nil || v.State == "released" || v.ExpiresAt <= stamp(at) {
		next := &Reservation{ID: h.ID, OperationID: h.OperationID, PrincipalID: h.PrincipalID, Amount: a, State: "held", CreatedAt: stamp(at), ExpiresAt: stamp(at.Add(ttl))}
		if err = b.checkLease(ctx, lock, owner); err != nil {
			return nil, err
		}
		var won bool
		if v == nil {
			won, err = b.Store.Add(ctx, key, next, ttl+time.Minute)
		} else {
			won, err = b.Store.CompareAndSet(ctx, key, v, next, ttl+time.Minute)
		}
		if err != nil {
			return nil, err
		}
		if !won {
			return nil, ErrBudgetBusy
		}
		v = next
	}
	if l.PerWindow == nil {
		return v, nil
	}
	// A prior attempt may have stopped between writing the hold, indexing it
	// and checking the cap. Every held replay must repeat the entire check.
	_, err = b.index(ctx, code, h.ID)
	if err == nil {
		for i := 0; i < 3; i++ {
			var total int64
			var last string
			total, last, err = b.live(ctx, code)
			if err != nil || total <= *l.PerWindow {
				break
			}
			if last != h.ID || i == 2 {
				err = limited("Window cap %s would be exceeded (%s held)", FormatMoney(Money{*l.PerWindow, a.Format}), FormatMoney(Money{total, a.Format}))
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	if err != nil {
		var limit *BudgetExceededError
		if errors.As(err, &limit) {
			if e := b.checkLease(ctx, lock, owner); e != nil {
				return nil, e
			}
			released := *v
			released.State = "released"
			ok, e := b.Store.CompareAndSet(ctx, key, v, &released, 0)
			if e != nil {
				return nil, e
			}
			if !ok {
				return nil, ErrBudgetBusy
			}
		}
		return nil, err
	}
	current, err := b.get(ctx, h.ID)
	if err != nil {
		return nil, err
	}
	if current == nil || *current != *v {
		return nil, ErrBudgetBusy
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
	return b.transition(ctx, id, outcome, nil)
}

func (b *SpendBudget) transition(ctx context.Context, id, outcome string, expected *Hold) (*Reservation, error) {
	if outcome != "settled" && outcome != "released" {
		return nil, ErrBudgetTransition
	}
	for range 5 {
		v, e := b.get(ctx, id)
		if e != nil {
			return nil, e
		}
		if v == nil || v.State != "held" || (expected != nil && !expected.matches(v)) {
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

// confirm is for authenticated provider evidence, including late reconciliation.
// A captured payment must count even after its short-lived hold disappeared.
// Never apply a new pre-spend decision to money that already moved.
func (b *SpendBudget) confirm(ctx context.Context, h Hold) error {
	if _, err := AssertMoney(h.Amount, false, nil); err != nil {
		return err
	}
	code := h.Amount.Format.Code
	l, err := b.limit(code)
	if err != nil {
		return err
	}
	if l.Decimals >= 0 && l.Decimals != h.Amount.Format.Decimals {
		return ErrBudgetTransition
	}
	for range 8 {
		old, err := b.get(ctx, h.ID)
		if err != nil {
			return err
		}
		if old != nil && !h.matches(old) {
			return ErrBudgetTransition
		}
		if old == nil || old.State != "settled" {
			now := instant(b.Now)
			ttl := time.Duration(l.WindowSeconds-now.Unix()%l.WindowSeconds+60) * time.Second
			next := Reservation{ID: h.ID, PrincipalID: h.PrincipalID, OperationID: h.OperationID, Amount: h.Amount, State: "settled", CreatedAt: stamp(now), SettledAt: stamp(now), ExpiresAt: stamp(now.Add(ttl))}
			var won bool
			if old == nil {
				won, err = b.Store.Add(ctx, b.key(h.ID), &next, ttl)
			} else {
				if old.State != "held" && old.State != "released" {
					return ErrBudgetTransition
				}
				next.CreatedAt, next.ExpiresAt = old.CreatedAt, old.ExpiresAt
				won, err = b.Store.CompareAndSet(ctx, b.key(h.ID), old, &next, ttl)
			}
			if err != nil {
				return err
			}
			if !won {
				continue
			}
		}
		if l.PerWindow != nil {
			_, err = b.index(ctx, code, h.ID)
		}
		return err
	}
	return ErrBudgetBusy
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

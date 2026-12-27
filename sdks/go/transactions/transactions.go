// Package transactions provides one durable claim per merchant purchase and
// effect. Each adapter must authorize the exact terms even on a replay.
package transactions

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

// Intent is created by the merchant. TermsHash is a lowercase SHA-256 digest.
type Intent struct{ Merchant, PurchaseID, Effect, Subject, TermsHash string }

// Context identifies the original provider operation even on a different route.
type Context struct{ Key, Route string }

// Resolution requires an opaque reference for success and no reference otherwise.
type Resolution struct{ Status, Reference string }

type Record struct {
	Key       string `json:"key"`
	Binding   string `json:"binding"`
	Route     string `json:"route"`
	Status    string `json:"status"`
	Reference string `json:"reference"`
}

type Authorization func(context.Context) (bool, error)
type Action func(context.Context, Context) (Resolution, error)

var (
	ErrInvalid      = errors.New("Transaction invalid")
	ErrForbidden    = errors.New("Transaction forbidden")
	ErrConflict     = errors.New("Transaction conflict")
	ErrMissing      = errors.New("Transaction missing")
	ErrStore        = errors.New("Transaction store")
	ErrInconsistent = errors.New("Transaction inconsistent")
	label           = regexp.MustCompile("^[A-Za-z0-9._:/-]{1,64}$")
	opaque          = regexp.MustCompile("^[!-~]{1,256}$")
	hash            = regexp.MustCompile("^[a-f0-9]{64}$")
)

func digest(fields ...string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(strings.Join(fields, "\n"))))
}

// Claim builds a proposed row. When using a host database the merchant
// must authorize the operation and atomically insert only if absent.
func Claim(in Intent, route string) (Record, error) {
	if !opaque.MatchString(in.Merchant) || !opaque.MatchString(in.PurchaseID) ||
		!opaque.MatchString(in.Subject) || !label.MatchString(in.Effect) ||
		!hash.MatchString(in.TermsHash) || !label.MatchString(route) {
		return Record{}, ErrInvalid
	}
	key := "agt1_" + digest("agentgate/transaction/v1", in.Merchant, in.PurchaseID, in.Effect)
	binding := digest("agentgate/binding/v1", key, in.Subject, in.TermsHash)
	return Record{Key: key, Binding: binding, Route: route, Status: "running"}, nil
}

func (r Record) pending() bool { return r.Status == "running" || r.Status == "unknown" }
func (r Record) terminal() bool {
	return (r.Status == "succeeded" && opaque.MatchString(r.Reference)) ||
		((r.Status == "cancelled" || r.Status == "failed") && r.Reference == "")
}
func (r Record) storage() string { return "transactions:v1:" + r.Key }

// Journal requires shared storage with atomic Add and CompareAndSet, without eviction.
type Journal struct{ store state.Store }

func NewJournal(store state.Store) *Journal { return &Journal{store} }

func (j *Journal) read(ctx context.Context, claim Record) (Record, error) {
	value, err := j.store.Get(ctx, claim.storage())
	if err != nil {
		return Record{}, ErrStore
	}
	if value == nil {
		return Record{}, ErrMissing
	}
	fields, ok := value.(map[string]any)
	if !ok || len(fields) != 5 {
		return Record{}, ErrStore
	}
	var r Record
	for name, field := range map[string]*string{"key": &r.Key, "binding": &r.Binding, "route": &r.Route, "status": &r.Status, "reference": &r.Reference} {
		s, ok := fields[name].(string)
		if !ok {
			return Record{}, ErrStore
		}
		*field = s
	}
	if r.Key != claim.Key || !hash.MatchString(r.Binding) || !label.MatchString(r.Route) ||
		!(r.terminal() || (r.pending() && r.Reference == "")) {
		return Record{}, ErrStore
	}
	if r.Binding != claim.Binding {
		return Record{}, ErrConflict
	}
	return r, nil
}

func (j *Journal) prepare(ctx context.Context, in Intent, route string, authorize Authorization) (Record, error) {
	r, err := Claim(in, route)
	if err != nil {
		return Record{}, err
	}
	if j.store == nil {
		return Record{}, ErrStore
	}
	if authorize == nil {
		return Record{}, ErrForbidden
	}
	if ok, err := authorize(ctx); err != nil || !ok || ctx.Err() != nil {
		return Record{}, ErrForbidden
	}
	return r, nil
}

func resolve(ctx context.Context, action Action, row Record) Record {
	result, err := action(ctx, Context{row.Key, row.Route})
	row.Status, row.Reference = result.Status, result.Reference
	if err != nil || !row.terminal() {
		row.Status, row.Reference = "unknown", ""
	}
	return row
}

func (j *Journal) finish(ctx context.Context, row, next Record) (Record, error) {
	// A lookup may race the original worker. At most two forward edges exist.
	for range 2 {
		if row.Route != next.Route {
			return Record{}, ErrInconsistent
		}
		if !row.pending() {
			if !next.pending() && row != next {
				return Record{}, ErrInconsistent
			}
			return row, nil
		}
		if row == next {
			return row, nil
		}
		won, err := j.store.CompareAndSet(ctx, row.storage(), row, next, 0)
		if err != nil {
			return Record{}, ErrStore
		}
		if won {
			return next, nil
		}
		row, err = j.read(ctx, row)
		if err != nil {
			return Record{}, err
		}
	}
	if row == next {
		return row, nil
	}
	return Record{}, ErrInconsistent
}

// Execute dispatches only on a confirmed atomic insert. A lost reply
// leaves an unresolved claim, including when the context is cancelled.
func (j *Journal) Execute(ctx context.Context, in Intent, route string, authorize Authorization, dispatch Action) (Record, error) {
	if dispatch == nil {
		return Record{}, ErrInvalid
	}
	claim, err := j.prepare(ctx, in, route, authorize)
	if err != nil {
		return Record{}, err
	}
	won, err := j.store.Add(ctx, claim.storage(), claim, 0)
	if err != nil {
		return Record{}, ErrStore
	}
	if !won {
		return j.read(ctx, claim)
	}
	if ctx.Err() != nil {
		return claim, nil
	}
	return j.finish(ctx, claim, resolve(ctx, dispatch, claim))
}

// Inspect never contacts the provider.
func (j *Journal) Inspect(ctx context.Context, in Intent, authorize Authorization) (Record, error) {
	claim, err := j.prepare(ctx, in, "inspect", authorize)
	if err != nil {
		return Record{}, err
	}
	return j.read(ctx, claim)
}

// Recover only consults authoritative evidence. Never create an effect in lookup.
func (j *Journal) Recover(ctx context.Context, in Intent, authorize Authorization, lookup Action) (Record, error) {
	if lookup == nil {
		return Record{}, ErrInvalid
	}
	row, err := j.Inspect(ctx, in, authorize)
	if err != nil || !row.pending() {
		return row, err
	}
	next := resolve(ctx, lookup, row)
	if next.pending() {
		return j.read(ctx, row)
	}
	return j.finish(ctx, row, next)
}

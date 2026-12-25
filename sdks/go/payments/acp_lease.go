package payments

import (
	"context"
	"errors"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
	"github.com/google/uuid"
)

const acpLeaseTTL = 30 * time.Second

var errACPLeaseLost = errors.New("checkout request lease lost")

type acpLeaseKey struct{}

// The request idempotency key and session mutation key have independent
// short leases. Cached successful responses use their full retention TTL.
type acpLease struct {
	store  state.Store
	key    string
	marker object
	parent *acpLease
	stop   chan struct{}
	done   chan struct{}
	once   sync.Once
	lost   atomic.Bool
	cancel context.CancelFunc
}

func claimACP(ctx context.Context, store state.Store, key string, marker object) (context.Context, *acpLease, error) {
	previous, err := store.Get(ctx, key)
	if err != nil {
		return ctx, nil, err
	}
	marker["owner"] = uuid.NewString()
	var won bool
	switch {
	case previous == nil:
		won, err = store.Add(ctx, key, marker, acpLeaseTTL)
	case asObject(previous)["status"] == "released" || asObject(previous)["active"] == false:
		won, err = store.CompareAndSet(ctx, key, previous, marker, acpLeaseTTL)
	default:
		return ctx, nil, nil
	}
	if err != nil || !won {
		current, check := store.Get(ctx, key)
		if check != nil {
			return ctx, nil, check
		}
		if asObject(current)["owner"] != marker["owner"] {
			return ctx, nil, err
		}
	}
	parent, _ := ctx.Value(acpLeaseKey{}).(*acpLease)
	work, cancel := context.WithCancel(ctx)
	lease := &acpLease{store: store, key: key, marker: marker, parent: parent, stop: make(chan struct{}), done: make(chan struct{}), cancel: cancel}
	go lease.renew(context.WithoutCancel(ctx))
	return context.WithValue(work, acpLeaseKey{}, lease), lease, nil
}

func (l *acpLease) renew(ctx context.Context) {
	defer close(l.done)
	tick := time.NewTicker(acpLeaseTTL / 3)
	defer tick.Stop()
	for {
		select {
		case <-l.stop:
			return
		case <-tick.C:
			attempt, cancel := context.WithTimeout(ctx, 5*time.Second)
			var ok bool
			err := retryRecord(attempt, func() error {
				var e error
				ok, e = l.store.CompareAndSet(attempt, l.key, l.marker, l.marker, acpLeaseTTL)
				return e
			})
			cancel()
			if err != nil || !ok {
				l.lost.Store(true)
				l.cancel()
				return
			}
		}
	}
}

func ownsACP(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	for l, _ := ctx.Value(acpLeaseKey{}).(*acpLease); l != nil; l = l.parent {
		if l.lost.Load() {
			return errACPLeaseLost
		}
		current, err := l.store.Get(ctx, l.key)
		if err != nil {
			return err
		}
		if asObject(current)["owner"] != l.marker["owner"] {
			return errACPLeaseLost
		}
	}
	return nil
}

func (l *acpLease) finish() {
	l.once.Do(func() { close(l.stop); <-l.done })
}

func (l *acpLease) commit(ctx context.Context, value object, ttl time.Duration) error {
	l.finish()
	if l.lost.Load() {
		return errACPLeaseLost
	}
	return retryRecord(ctx, func() error {
		ok, err := l.store.CompareAndSet(ctx, l.key, l.marker, value, ttl)
		if ok && err == nil {
			return nil
		}
		// Recover a lost CAS acknowledgement without replacing another owner.
		current, check := l.store.Get(ctx, l.key)
		if check != nil {
			return check
		}
		if asObject(current)["requestHash"] == value["requestHash"] {
			h, e := digest(current)
			want, w := digest(value)
			if e == nil && w == nil && h == want {
				return nil
			}
		}
		if err != nil {
			return err
		}
		return errACPLeaseLost
	})
}

func (l *acpLease) release() {
	l.finish()
	l.cancel()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	// A committed result or a new request no longer matches this owner.
	if err := retryRecord(ctx, func() error {
		_, e := l.store.CompareAndSet(ctx, l.key, l.marker, object{"status": "released"}, time.Second)
		return e
	}); err != nil {
		log.Print("agentgate ACP: request lock could not be released, short expiry remains active")
	}
}

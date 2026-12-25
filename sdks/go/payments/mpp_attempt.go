package payments

import (
	"context"
	"crypto/rand"
	"errors"
	"maps"
	"time"
)

const proofLease = 10 * time.Second

func retryVerification(method MPPMethod) bool {
	if v, ok := method.(interface{ Idempotent() bool }); ok {
		return v.Idempotent()
	}
	return method.Capabilities()["idempotent"] == true
}

// A store can fail just after accepting a write. Retrying the exact receipt
// is safe. Retries of a conditional write also check the recorded owner.
func retryMPP(ctx context.Context, action func() error) error {
	var err error
	for i := 0; i < 4; i++ {
		if i > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(5 * time.Millisecond << (i - 1)):
			}
		}
		if err = action(); err == nil {
			return nil
		}
	}
	return err
}

func verifyProof(ctx context.Context, method MPPMethod, c, payload object) (reference string, err error) {
	defer func() {
		if recover() != nil {
			reference = ""
			err = mppError("in_progress")
		}
	}()
	reference, err = method.Verify(ctx, maps.Clone(c), payload)
	if err == nil && reference == "" {
		err = mppError("in_progress")
	}
	return
}

// A preparing marker is short-lived and private to this invocation. A worker
// which died before saving its payload cannot strand the entire challenge.
// After promotion the ordinary proof hash is the durable reservation.
func (m *MPP) reserve(ctx context.Context, id, proof string, expires time.Time) (bool, error) {
	store := m.opts.Store
	key := "mpp:used:" + id
	owner := rand.Text()
	marker := object{"status": "preparing", "owner": owner, "proof": proof}
	held, err := store.Get(ctx, key)
	if err != nil {
		return false, err
	}
	if held != nil && asObject(held)["status"] != "released" {
		if current, ok := held.(string); ok && !mppSame(current, proof) {
			return false, mppError("verification_failed")
		}
		return false, nil
	}
	start := time.Now()
	claimed := false
	if held == nil {
		claimed, err = store.Add(ctx, key, marker, proofLease)
	} else {
		claimed, err = store.CompareAndSet(ctx, key, held, marker, proofLease)
	}
	if err != nil {
		// Acknowledgement lost. Resume only our own reservation.
		current, check := store.Get(ctx, key)
		if check != nil || asObject(current)["owner"] != owner {
			return false, err
		}
		claimed = true
	}
	if !claimed {
		return false, nil
	}
	promoted := false
	defer func() {
		if !promoted {
			_, _ = store.CompareAndSet(ctx, key, marker, object{"status": "released"}, m.retention)
		}
	}()
	for _, part := range []string{"outcome", "accepted"} {
		prior, e := store.Get(ctx, "mpp:"+part+":"+id)
		if e != nil || prior != nil {
			return false, e
		}
	}
	// Never overwrite a payload stored by a successor after this preflight
	// was stalled. Read the previous value before confirming ownership and
	// require that exact value at the write.
	payloadKey := "mpp:payload:" + id
	previous, err := store.Get(ctx, payloadKey)
	if err != nil {
		return false, err
	}
	// A crashed preparer may already have installed a proof. Only that
	// proof may finish preparation. A different proof needs the unique
	// release marker written after a definitive refusal.
	if previous != nil && previous != proof && asObject(previous)["status"] != "released" {
		return false, mppError("verification_failed")
	}
	current, err := store.Get(ctx, key)
	if err != nil || asObject(current)["owner"] != owner {
		return false, err
	}
	var saved bool
	if previous == nil {
		saved, err = store.Add(ctx, payloadKey, proof, m.retention)
	} else {
		saved, err = store.CompareAndSet(ctx, payloadKey, previous, proof, m.retention)
	}
	if err != nil || !saved {
		return false, mppError("in_progress")
	}
	if time.Since(start) >= proofLease || expires.UnixMilli() < m.now() {
		return false, mppError("expired")
	}
	promoted, err = store.CompareAndSet(ctx, key, marker, proof, m.retention)
	if err != nil && time.Since(start) < proofLease {
		current, check := store.Get(ctx, key)
		if check == nil && current == proof && time.Since(start) < proofLease {
			return true, nil
		}
	}
	return promoted, err
}

// Consume exactly one retry ticket, only for the same challenge, request,
// account and proof. A delivered or accepted result always takes priority.
func (m *MPP) retryProof(ctx context.Context, id, proof string) (bool, error) {
	store := m.opts.Store
	key := "mpp:retry:" + id
	retry, err := store.Get(ctx, key)
	if err != nil || retry != proof {
		return false, err
	}
	for _, part := range []string{"used", "payload", "accepted", "outcome"} {
		value, e := store.Get(ctx, "mpp:"+part+":"+id)
		if e != nil {
			return false, e
		}
		if part == "used" || part == "payload" {
			if value != proof {
				return false, nil
			}
		} else if value != nil {
			return false, nil
		}
	}
	ticket, err := store.Take(ctx, key)
	return ticket == proof, err
}

func (m *MPP) processProof(ctx context.Context, method MPPMethod, c, payload object, proof string, expires time.Time) (object, error) {
	store := m.opts.Store
	id := asString(c["id"])
	key := "mpp:used:" + id
	// Expiry limits new verification, never retrieval of a retained payment.
	if expires.UnixMilli() < m.now() {
		for _, part := range []string{"accepted", "outcome", "used"} {
			value, e := store.Get(ctx, "mpp:"+part+":"+id)
			if e != nil {
				return nil, e
			}
			if value != nil && asObject(value)["status"] != "released" {
				return m.recover(ctx, c, proof)
			}
		}
		return nil, mppError("expired")
	}
	repeatable := retryVerification(method)
	won, err := m.reserve(ctx, id, proof, expires)
	if err != nil {
		return nil, err
	}
	if !won {
		if repeatable {
			won, err = m.retryProof(ctx, id, proof)
			if err != nil {
				return nil, err
			}
		}
		if !won {
			return m.recover(ctx, c, proof)
		}
	}

	ref, err := verifyProof(ctx, method, c, payload)
	if err != nil {
		var decline *MPPError
		if errors.As(err, &decline) && decline.Code == "verification_failed" {
			marker := object{"status": "released", "owner": rand.Text()}
			if ok, _ := store.CompareAndSet(ctx, "mpp:payload:"+id, proof, marker, m.retention); ok {
				_, _ = store.CompareAndSet(ctx, key, proof, marker, m.retention)
			}
			return nil, mppError("verification_failed")
		}
		if repeatable {
			// A lost response to Add may already have issued a ticket. Never
			// recreate it while another client might be consuming the first.
			_, _ = store.Add(ctx, "mpp:retry:"+id, proof, m.retention)
		}
		return nil, mppError("in_progress")
	}
	receipt := object{"status": "success", "method": c["method"], "timestamp": stamp(instant(m.opts.Now)), "reference": ref}
	if retryMPP(ctx, func() error { return store.Set(ctx, "mpp:accepted:"+id, receipt, m.retention) }) != nil {
		return nil, &MPPError{"in_progress", receipt}
	}
	if v, e := m.begin(ctx, c, receipt); e != nil {
		return nil, &MPPError{"in_progress", receipt}
	} else if v != nil {
		return v, nil
	}
	return m.recover(ctx, c, proof)
}

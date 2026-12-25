package payments

import (
	"context"
	"crypto/rand"
	"time"
)

func (m *MPP) now() int64           { return instant(m.opts.Now).UnixMilli() }
func (m *MPP) Lease() time.Duration { return m.opts.Lease }
func (m *MPP) Outcome(ctx context.Context, id string) (map[string]any, error) {
	row, e := m.opts.Store.Get(ctx, "mpp:outcome:"+id)
	return asObject(row), e
}
func (m *MPP) begin(ctx context.Context, c, r object) (object, error) {
	id := asString(c["id"])
	token := rand.Text()
	claim := object{"at": m.now(), "token": token}
	row := object{"status": "pending", "delivered": object{}, "receipt": r, "claim": claim}
	var ok bool
	e := retryMPP(ctx, func() error {
		var err error
		ok, err = m.opts.Store.Add(ctx, "mpp:outcome:"+id, row, m.retention)
		if ok && err == nil {
			return nil
		}
		prior, check := m.Outcome(ctx, id)
		if check == nil && asObject(prior["claim"])["token"] == token {
			ok = true
			return nil
		}
		if err != nil {
			return err
		}
		return check
	})
	if !ok || e != nil {
		return nil, e
	}
	// The outcome retains the original claim even if we cannot create a marker.
	_, _ = m.opts.Store.Add(ctx, "mpp:claim:"+id, claim, m.retention)
	return object{"challenge": c, "receipt": r, "claim": token}, nil
}
func (m *MPP) recover(ctx context.Context, c object, proof string) (object, error) {
	id := asString(c["id"])
	saved, e := m.opts.Store.Get(ctx, "mpp:payload:"+id)
	if e != nil {
		return nil, e
	}
	if saved == nil {
		return nil, mppError("in_progress")
	}
	if !mppSame(asString(saved), proof) {
		return nil, mppError("verification_failed")
	}
	row, e := m.Outcome(ctx, id)
	if e != nil {
		return nil, e
	}
	if row == nil {
		r, e := m.opts.Store.Get(ctx, "mpp:accepted:"+id)
		if e != nil {
			return nil, e
		}
		if r != nil {
			v, e := m.begin(ctx, c, asObject(r))
			if e != nil {
				return nil, e
			}
			if v != nil {
				v["recovered"] = true
				return v, nil
			}
			row, e = m.Outcome(ctx, id)
			if e != nil {
				return nil, e
			}
		}
		if row == nil {
			return nil, mppError("in_progress")
		}
	}
	receipt := asObject(row["receipt"])
	out := object{"challenge": c, "receipt": receipt, "recovered": true}
	switch row["status"] {
	case "delivered", nil:
		return out, nil
	case "refund-review":
		return nil, &MPPError{"verification_failed", receipt}
	}
	token, e := m.takeClaim(ctx, id, row)
	if e != nil || token == "" {
		return nil, &MPPError{"in_progress", receipt}
	}
	out["claim"] = token
	return out, nil
}
func (m *MPP) mark(ctx context.Context, index string, held any, marker object) (bool, error) {
	if held == nil {
		return m.opts.Store.Add(ctx, index, marker, m.retention)
	}
	return m.opts.Store.CompareAndSet(ctx, index, held, marker, m.retention)
}
func mppAt(value any) int64 { n, _ := ap2Int(value); return n }
func (m *MPP) takeClaim(ctx context.Context, id string, row object) (string, error) {
	index := "mpp:claim:" + id
	held, e := m.opts.Store.Get(ctx, index)
	if e != nil {
		return "", e
	}
	marker, prior := asObject(held), asObject(row["claim"])
	at := max(mppAt(marker["at"]), mppAt(prior["at"]), mppAt(row["at"]))
	if m.now()-at < m.Lease().Milliseconds() && (row["status"] == "pending" || held != nil && marker["token"] != prior["token"]) {
		return "", nil
	}
	token := rand.Text()
	mine := object{"token": token, "at": m.now()}
	// Win the marker before the durable record, so renewal invalidates a stale read.
	if ok, e := m.mark(ctx, index, held, mine); !ok || e != nil {
		return "", e
	}
	next := object{"receipt": row["receipt"], "delivered": object{}, "status": "pending", "claim": mine}
	ok, e := m.opts.Store.CompareAndSet(ctx, "mpp:outcome:"+id, row, next, m.retention)
	if ok && e == nil {
		return token, nil
	}
	if held != nil {
		_, _ = m.opts.Store.CompareAndSet(ctx, index, mine, held, m.retention)
	}
	return "", e
}
func mppOwner(v, row object) bool {
	token := asString(v["claim"])
	return token != "" && row["status"] == "pending" && asObject(row["claim"])["token"] == token
}
func (m *MPP) Renew(ctx context.Context, v map[string]any) (bool, error) {
	id := asString(asObject(v["challenge"])["id"])
	row, e := m.Outcome(ctx, id)
	if e != nil || !mppOwner(v, row) {
		return false, e
	}
	index := "mpp:claim:" + id
	held, e := m.opts.Store.Get(ctx, index)
	if e != nil || held != nil && asObject(held)["token"] != v["claim"] {
		return false, e
	}
	ok, e := m.mark(ctx, index, held, object{"token": v["claim"], "at": m.now()})
	if !ok || e != nil {
		return false, e
	}
	// Keep all evidence alive together. In particular, renewing only the
	// transient marker lets an active delivery outlive its durable record.
	if ok, e = m.opts.Store.CompareAndSet(ctx, "mpp:outcome:"+id, row, row, m.retention); !ok || e != nil {
		return false, e
	}
	return m.extendProof(ctx, id, row["receipt"])
}
func (m *MPP) extendProof(ctx context.Context, id string, receipt any) (bool, error) {
	s := m.opts.Store
	proof, e := s.Get(ctx, "mpp:payload:"+id)
	if e != nil || proof == nil {
		return false, e
	}
	for _, item := range []struct {
		part  string
		value any
	}{{"used", proof}, {"payload", proof}, {"accepted", receipt}} {
		if ok, e := s.CompareAndSet(ctx, "mpp:"+item.part+":"+id, item.value, item.value, m.retention); e != nil || !ok {
			return false, e
		}
	}
	return true, nil
}
func (m *MPP) finish(ctx context.Context, v object, status string, data object) (bool, error) {
	id := asString(asObject(v["challenge"])["id"])
	deadline := time.Now().Add(max(m.Lease(), time.Second))
	for {
		row, e := m.Outcome(ctx, id)
		if e == nil {
			if !mppOwner(v, row) {
				return false, nil
			}
			next := object{"status": status, "receipt": row["receipt"], "delivered": data}
			if status != "delivered" {
				next["error"] = "delivery_failed"
				next["claim"] = row["claim"]
			}
			var ok bool
			ok, e = m.opts.Store.CompareAndSet(ctx, "mpp:outcome:"+id, row, next, m.retention)
			if ok && e == nil {
				_, _ = m.extendProof(ctx, id, row["receipt"])
				return true, nil
			}
		}
		if !time.Now().Before(deadline) {
			return false, e
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// Record marks completion if and only if the worker still holds the claim.
func (m *MPP) Record(ctx context.Context, v, delivered map[string]any) (bool, error) {
	return m.finish(ctx, v, "delivered", delivered)
}

// Fail parks a payment for refund-review or permits a retry of fulfillment.
func (m *MPP) Fail(ctx context.Context, v map[string]any, status string) (bool, error) {
	if status == "" {
		status = "failed"
	}
	if status != "failed" && status != "refund-review" {
		return false, errMPPFormat
	}
	return m.finish(ctx, v, status, object{})
}

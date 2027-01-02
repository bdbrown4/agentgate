package payments

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"time"
	"unicode/utf8"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/google/uuid"
)

func validPaymentKey(key string) bool {
	return utf8.ValidString(key) && utf8.RuneCountInString(key) <= 255
}

// Recover only around merchant code. A panic after the provider accepted a
// payment is indistinguishable from losing its response.
func dispatch(ctx context.Context, method PaymentMethod, input DispatchInput) (out DispatchResult, err error) {
	defer func() {
		if recover() != nil {
			log.Print("agentgate: payment dispatch panicked, outcome requires reconciliation")
			out, err = DispatchResult{}, errors.New("payment outcome unknown")
		}
	}()
	return method.Dispatch(ctx, input)
}

// retryRecord retries bounded, idempotent storage operations. It must never
// wrap the provider call. A transient failure writing a status should not
// leave the merchant unable to reconcile a known capture.
func retryRecord(ctx context.Context, write func() error) error {
	var err error
	for i := 0; i < 8; i++ {
		if i > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(10 * time.Millisecond << (i - 1)):
			}
		}
		if err = write(); err == nil || errors.Is(err, ag.ErrOperationTransition) || errors.Is(err, errACPLeaseLost) || errors.Is(err, errACPSessionTooLarge) {
			return err
		}
	}
	return err
}

func (p *PaymentsEngine) finish(ctx context.Context, claim object, status, ref, reason string) error {
	return retryRecord(ctx, func() error {
		_, err := p.Journal.FinishClaim(ctx, claim, status, ref, reason)
		return err
	})
}

func (p *PaymentsEngine) stale(row object) bool {
	ttl := p.StaleRunningAfter
	if ttl <= 0 {
		ttl = 15 * time.Minute
	}
	when, err := time.Parse(time.RFC3339Nano, asString(row["updatedAt"]))
	return err == nil && !instant(p.Now).Before(when.Add(ttl))
}

// A confirmed provider result counts in the current window even if the
// original reservation expired before a support operator reconciled it.
func (p *PaymentsEngine) confirm(ctx context.Context, row object, total any) error {
	if p.Budget == nil {
		return nil
	}
	a, err := AssertMoney(total, false, nil)
	if err != nil {
		return err
	}
	h := Hold{ID: reservationID(row), OperationID: asString(row["id"]), PrincipalID: asString(row["principalId"]), Amount: a}
	return retryRecord(ctx, func() error { return p.Budget.confirm(ctx, h) })
}

func consentKeys(proof object) ([]string, error) {
	if proof == nil {
		return nil, nil
	}
	hash := asString(proof["checkoutHash"])
	if hash == "" {
		return nil, errors.New("missing checkout consent")
	}
	keys := []string{"payments:ap2:consent:" + hash}
	if raw, ok := proof["openClaimHashes"]; ok {
		var hashes []string
		if decode(raw, &hashes) != nil || hashes == nil {
			return nil, errors.New("malformed open mandate claims")
		}
		for _, h := range hashes {
			if h == "" {
				return nil, errors.New("missing open mandate claim")
			}
			keys = append(keys, "payments:ap2:open:"+h)
		}
	}
	slices.Sort(keys)
	return slices.Compact(keys), nil
}

func ownsConsent(v, claim object) bool {
	return v["operationId"] == claim["id"] && fmt.Sprint(v["attempt"]) == fmt.Sprint(claim["attempt"])
}

// Claim each issuer-signed open mandate as well as the closed checkout.
// Disclosing a different set of optional fields cannot refresh that grant.
func (p *PaymentsEngine) claimConsents(ctx context.Context, claim, proof object) (bool, error) {
	keys, err := consentKeys(proof)
	if err != nil {
		return false, err
	}
	for _, k := range keys {
		marker := object{"operationId": claim["id"], "attempt": claim["attempt"], "at": instant(p.Now).UnixMilli()}
		old, err := p.load(ctx, k)
		if err != nil {
			return false, err
		}
		var won bool
		switch {
		case old == nil:
			won, err = p.Store.Add(ctx, k, marker, 0)
		case old["status"] == "released" && asString(old["owner"]) != "":
			// An untagged legacy release has a one-minute TTL. Let it
			// expire instead of inheriting that deadline on a new claim.
			won, err = p.Store.CompareAndSet(ctx, k, old, marker, 0)
		case ownsConsent(old, claim):
			continue
		default:
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if !won {
			old, err = p.load(ctx, k)
			if err != nil || !ownsConsent(old, claim) {
				return false, err
			}
		}
	}
	return true, nil
}

func (p *PaymentsEngine) releaseConsents(ctx context.Context, claim, proof object) error {
	keys, err := consentKeys(proof)
	if err != nil {
		return err
	}
	var result error
	for _, k := range keys {
		tombstone := object{"status": "released", "owner": uuid.NewString()}
		err = retryRecord(ctx, func() error {
			old, err := p.load(ctx, k)
			if err != nil || !ownsConsent(old, claim) {
				return err
			}
			_, err = p.Store.CompareAndSet(ctx, k, old, tombstone, 0)
			return err
		})
		result = errors.Join(result, err)
	}
	return result
}

func (p *PaymentsEngine) interrupt(ctx context.Context, claim, proof object, requested *Hold) error {
	// No provider reached. Unwind partial claims before another attempt.
	// Even if the store cannot release them, only this same operation and
	// attempt may resume those consent markers.
	release := p.releaseConsents(ctx, claim, proof)
	// A retry can reuse this reservation ID as soon as the claim is pending.
	// Reserve can fail after writing the row. Compare terms inside the CAS.
	if requested != nil {
		release = errors.Join(release, retryRecord(ctx, func() error {
			_, err := p.Budget.transition(ctx, requested.ID, "released", requested)
			if errors.Is(err, ErrBudgetTransition) {
				return nil
			}
			return err
		}))
	}
	return errors.Join(release, retryRecord(ctx, func() error {
		_, err := p.Journal.InterruptClaim(ctx, claim, false)
		return err
	}))
}

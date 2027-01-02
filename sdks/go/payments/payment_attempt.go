package payments

import (
	"context"
	"errors"
	"maps"
	"time"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
)

// One worker owns this claim. It must either unwind before dispatch or
// record provider evidence afterwards. Neither path retries the provider.
type paymentAttempt struct {
	id, providerKey, method, fingerprint string
	claim, consent                       object
	input                                PayInput
}

func (a *paymentAttempt) terms() object {
	row := object{
		"merchant": a.input.Merchant, "total": a.input.Total, "fingerprint": a.fingerprint,
		"method": a.method, "providerKey": a.providerKey, "idempotencyKey": a.input.IdempotencyKey,
	}
	if a.consent != nil {
		row["ap2"] = a.consent
	}
	return row
}

// Claim and cleanup writes need their own deadline if the caller disconnects.
func paymentCleanupContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
}

// A nil outcome and nil error mean that the caller still owns the claim.
func (p *PaymentsEngine) prepareDispatch(ctx context.Context, a *paymentAttempt) (object, error) {
	var reserved *Reservation
	interrupt := func(cause error) (object, error) {
		finish, stop := paymentCleanupContext(ctx)
		defer stop()
		return nil, errors.Join(cause, p.interrupt(finish, a.claim, a.consent, reserved))
	}
	decline := func(reason, note string) (object, error) {
		finish, stop := paymentCleanupContext(ctx)
		defer stop()
		return declined(note), errors.Join(
			p.finish(finish, a.claim, "failed", "", reason),
			p.releaseConsents(finish, a.claim, a.consent),
		)
	}

	if err := p.Store.Set(ctx, termsKey(a.id), a.terms(), 0); err != nil {
		return interrupt(err)
	}
	if a.consent != nil {
		claimed, err := p.claimConsents(ctx, a.claim, a.consent)
		if err != nil {
			return interrupt(err)
		}
		if !claimed {
			return decline("consent already redeemed by another payment",
				"AP2: this signed consent was already redeemed by another payment operation; present fresh mandates")
		}
	}
	if p.Budget != nil {
		var err error
		reserved, err = p.Budget.Reserve(ctx, Hold{
			ID: reservationID(a.claim), PrincipalID: a.input.Principal.ID,
			OperationID: a.id, Amount: a.input.Total,
		})
		var limit *BudgetExceededError
		if errors.As(err, &limit) {
			return decline("budget: "+limit.Error(), "Spend limit reached: "+limit.Error())
		}
		if err != nil {
			return interrupt(err)
		}
	}
	if err := ctx.Err(); err != nil {
		return interrupt(err)
	}
	current, err := p.Journal.Get(ctx, a.id, nil)
	if err != nil {
		return interrupt(err)
	}
	if current["status"] != "running" || current["claimToken"] != a.claim["claimToken"] {
		finish, stop := paymentCleanupContext(ctx)
		defer stop()
		return uncertain(a.id, "Payment operation changed before dispatch; check its status"), errors.Join(
			p.close(finish, a.claim, "released"),
			p.releaseConsents(finish, a.claim, a.consent),
		)
	}
	// Some stores finish the read even after cancellation.
	if err := ctx.Err(); err != nil {
		return interrupt(err)
	}
	return nil, nil
}

func (p *PaymentsEngine) consumePaymentGrant(ctx context.Context, a *paymentAttempt, policy *ag.ToolPolicy, rule *ag.PolicyRule) (object, error) {
	// A host callback may have replaced the policy while preparing the claim.
	var reason string
	switch {
	case p.Policy != policy:
		reason = "the payment policy changed before dispatch"
	case policy != nil && !policy.Consume(a.input.Tool, a.input.Principal, rule):
		reason = "the permitted use was exhausted by a concurrent call"
	default:
		return nil, nil
	}
	finish, stop := paymentCleanupContext(ctx)
	defer stop()
	return declined("Policy: " + reason + "; nothing was dispatched"), errors.Join(
		p.finish(finish, a.claim, "failed", "", "policy: "+reason),
		p.close(finish, a.claim, "released"),
		p.releaseConsents(finish, a.claim, a.consent),
	)
}

func (p *PaymentsEngine) recordDispatch(ctx context.Context, a *paymentAttempt, result DispatchResult, dispatchErr error) (object, error) {
	finalize, cancel := paymentCleanupContext(ctx)
	defer cancel()
	if dispatchErr != nil {
		err := p.finish(finalize, a.claim, "unknown", "", "dispatch threw")
		return uncertain(a.id, "The payment result is unknown; it will be reconciled, not retried blindly"), err
	}
	if !result.OK && result.Definitive {
		return failed(result.Reason), errors.Join(
			p.finish(finalize, a.claim, "failed", "", result.Reason),
			p.close(finalize, a.claim, "released"),
			p.releaseConsents(finalize, a.claim, a.consent),
		)
	}
	verified := result.Status == "captured" || result.Status == "authorized"
	if !result.OK || !verified || result.ProviderReference == "" {
		reason := first(result.Reason, "Unverified dispatch")
		err := p.finish(finalize, a.claim, "unknown", "", reason)
		return uncertain(a.id, "Unverified result: "+reason), err
	}

	next := "Nothing further is needed."
	if result.Status == "authorized" {
		next = "The payment is authorized; capture completes it."
	}
	receipt := object{
		"operationId": a.id, "principalId": a.input.Principal.ID, "status": result.Status,
		"payee": a.input.Merchant, "total": a.input.Total, "at": stamp(instant(p.Now)),
		"nextAction": next, "supportReference": a.id, "providerReference": result.ProviderReference,
	}
	if err := p.saveProviderEvidence(finalize, a, receipt, result.ProviderReference); err != nil {
		finish, stop := paymentCleanupContext(ctx)
		defer stop()
		recoverErr := p.finish(finish, a.claim, "unknown", "", "Interrupted while recording the provider outcome")
		return uncertain(a.id, "Payment evidence could not be saved. Check the provider before paying again."), recoverErr
	}
	if p.Receipts != nil {
		if err := p.Receipts.Save(finalize, maps.Clone(receipt)); err != nil {
			return nil, err
		}
	}
	return object{"result": "paid", "receipt": receipt}, nil
}

// Make the receipt and settlement durable before publishing success to replays.
func (p *PaymentsEngine) saveProviderEvidence(ctx context.Context, a *paymentAttempt, receipt object, ref string) error {
	stored := a.terms()
	stored["providerReference"] = ref
	if err := retryRecord(ctx, func() error {
		return p.Store.Set(ctx, termsKey(a.id), stored, 0)
	}); err != nil {
		return err
	}
	if err := retryRecord(ctx, func() error {
		return p.save(ctx, receipt, a.providerKey, a.method)
	}); err != nil {
		return err
	}
	if err := p.confirm(ctx, a.claim, a.input.Total); err != nil {
		return err
	}
	if err := p.finish(ctx, a.claim, "succeeded", ref, ""); err != nil {
		return err
	}
	p.expireSettledTerms(ctx, a.id, stored)
	return nil
}

func (p *PaymentsEngine) expireSettledTerms(ctx context.Context, id string, terms object) {
	// Cleanup only applies to the settled snapshot. A storage error here
	// can retain evidence longer but cannot undo the recorded success.
	_, _ = p.Store.CompareAndSet(ctx, termsKey(id), terms, terms, 24*time.Hour)
}

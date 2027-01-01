package payments

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"strings"
	"time"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/state"
)

// Capabilities describes exactly the operations supplied by the host.
type Capabilities struct {
	Name       string   `json:"name"`
	Versions   []string `json:"versions"`
	Operations []string `json:"operations"`
	Simulated  bool     `json:"simulated"`
}
type DispatchInput struct {
	OperationID, IdempotencyKey, Payee, HandlerID, Description string
	Amount                                                     Money
}
type DispatchResult struct {
	OK, Definitive                    bool
	Status, ProviderReference, Reason string
}
type Evidence struct {
	State, Detail string
	Amount        *Money
}

// PaymentMethod keeps the instrument and processor credentials with the host.
type PaymentMethod interface {
	Capabilities() Capabilities
	HandlerID() string
	Idempotent() bool
	Dispatch(context.Context, DispatchInput) (DispatchResult, error)
	Status(ctx context.Context, key, reference string) (Evidence, error)
}
type ReceiptStore interface {
	Get(context.Context, string) (map[string]any, error)
	Save(context.Context, map[string]any) error
}

// ConsentVerifier verifies both mandates against a single checkout before the operation is claimed.
type ConsentVerifier interface {
	MerchantID() string
	VerifyPair(context.Context, map[string]any, Money, []Item) (map[string]any, error)
}
type PayInput struct {
	Principal      ag.Principal   `json:"-"`
	Merchant       string         `json:"merchant"`
	Action         string         `json:"action"`
	Items          []Item         `json:"items"`
	Total          Money          `json:"total"`
	IdempotencyKey string         `json:"idempotencyKey"`
	Tool           string         `json:"tool"`
	Method         string         `json:"method,omitempty"`
	ExpiresAt      string         `json:"expiresAt,omitempty"`
	Description    string         `json:"description,omitempty"`
	Mandates       map[string]any `json:"mandates,omitempty"`
}

func (p PayInput) Fingerprint() (string, error) {
	return TermsFingerprint(Terms{Merchant: p.Merchant, Action: p.Action, Items: p.Items, Total: p.Total, Currency: p.Total.Format.Code, Method: p.Method, ExpiresAt: p.ExpiresAt})
}

type PaymentsEngine struct {
	Store     state.Store
	Journal   *ag.OperationJournal
	Methods   []PaymentMethod
	Receipts  ReceiptStore
	Policy    *ag.ToolPolicy
	Approvals *ag.ApprovalGate
	Budget    *SpendBudget
	AP2       ConsentVerifier
	Now       func() time.Time
	// StaleRunningAfter bounds a worker's in-flight period before Reconcile
	// may ask the original provider. Zero defaults to 15 minutes. Set it
	// above the longest legitimate dispatch in this deployment.
	StaleRunningAfter time.Duration
}

func NewPaymentsEngine(store state.Store, methods ...PaymentMethod) *PaymentsEngine {
	return &PaymentsEngine{Store: store, Methods: methods, Journal: ag.NewOperationJournal(store)}
}
func (p *PaymentsEngine) Method(name string) (PaymentMethod, error) {
	var names []string
	for _, m := range p.Methods {
		n := m.Capabilities().Name
		if name == "" || n == name {
			return m, nil
		}
		names = append(names, n)
	}
	if len(names) == 0 {
		return nil, errors.New("No payment method is configured on this host")
	}
	return nil, fmt.Errorf("Unsupported payment method '%s' (configured: %s)", name, strings.Join(names, ", "))
}
func asString(v any) string { s, _ := v.(string); return s }
func asObject(v any) object { s, _ := v.(object); return s }
func first(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}
func encodeComponent(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&15])
		}
	}
	return b.String()
}
func (p *PaymentsEngine) resolve(ctx context.Context, in PayInput) (string, string, bool, error) {
	var tenant any
	if p.AP2 != nil {
		tenant = p.AP2.MerchantID()
	}
	scope, err := digest([]any{"agentgate.payments.v2", in.Principal.ID, tenant})
	if err != nil {
		return "", "", false, err
	}
	scoped := "pay2:" + scope[:16] + ":" + encodeComponent(in.IdempotencyKey)
	legacy := "pay:" + in.IdempotencyKey
	old, e := p.Journal.Get(ctx, legacy, nil)
	if e != nil {
		return "", "", false, e
	}
	if old != nil && old["principalId"] == in.Principal.ID {
		other, e := p.Journal.Get(ctx, scoped, nil)
		return legacy, in.IdempotencyKey, other != nil, e
	}
	return scoped, scoped, false, nil
}
func termsKey(id string) string   { return "payments:engine:terms:" + id }
func outcomeKey(id string) string { return "payments:engine:outcome:" + id }
func (p *PaymentsEngine) load(ctx context.Context, key string) (object, error) {
	v, e := p.Store.Get(ctx, key)
	return asObject(v), e
}
func (p *PaymentsEngine) save(ctx context.Context, receipt object, key, method string) error {
	return p.Store.Set(ctx, outcomeKey(asString(receipt["operationId"])), object{"receipt": receipt, "providerKey": key, "method": optional(method)}, 0)
}

// Receipt is a trusted host lookup. Check ownership and remove principalId before disclosure.
func (p *PaymentsEngine) Receipt(ctx context.Context, id string) (map[string]any, error) {
	if p.Receipts != nil {
		r, e := p.Receipts.Get(ctx, id)
		if e != nil || r != nil {
			return r, e
		}
	}
	v, e := p.load(ctx, outcomeKey(id))
	return asObject(v["receipt"]), e
}
func uncertain(id, note string) object {
	return object{"result": "needs-reconcile", "operationId": id, "note": note}
}
func declined(note string) object { return object{"result": "declined", "note": note} }
func unknown(note string) object  { return object{"result": "still-unknown", "note": note} }
func failed(note string) object   { return object{"result": "failed", "note": note, "definitive": true} }
func (p *PaymentsEngine) fromEvidence(row object, proof Evidence, payee string, amount any, ref string) (object, error) {
	if proof.Amount != nil {
		amount = *proof.Amount
	}
	total, err := AssertMoney(amount, false, nil)
	if err != nil {
		return nil, err
	}
	result := object{"operationId": row["id"], "principalId": row["principalId"], "status": proof.State, "payee": payee,
		"total": total, "at": stamp(instant(p.Now)), "nextAction": "Reconciled from provider evidence.", "supportReference": row["id"]}
	if ref != "" {
		result["providerReference"] = ref
	}
	return result, nil
}
func (p *PaymentsEngine) recover(ctx context.Context, row object, payee string, total any, name string) (object, error) {
	id := asString(row["id"])
	stored, e := p.load(ctx, termsKey(id))
	if e != nil {
		return nil, e
	}
	prior, e := p.load(ctx, outcomeKey(id))
	if e != nil {
		return nil, e
	}
	key := first(asString(prior["providerKey"]), asString(stored["providerKey"]), strings.TrimPrefix(id, "pay:"))
	method := first(asString(prior["method"]), asString(stored["method"]), name)
	ref := first(asString(stored["providerReference"]), asString(asObject(prior["receipt"])["providerReference"]), asString(row["resultRef"]))
	provider, e := p.Method(method)
	if e != nil {
		return nil, e
	}
	proof, e := provider.Status(ctx, key, ref)
	if e != nil {
		return nil, e
	}
	switch proof.State {
	case "captured", "authorized", "refunded", "failed":
	default:
		return nil, nil
	}
	if v := stored["total"]; v != nil {
		total = v
	}
	r, e := p.fromEvidence(row, proof, first(asString(stored["merchant"]), payee), total, ref)
	if e != nil {
		return nil, e
	}
	return r, p.save(ctx, r, key, method)
}
func (p *PaymentsEngine) replay(ctx context.Context, row object, in PayInput) (object, error) {
	id := asString(row["id"])
	switch row["status"] {
	case "pending":
		return nil, nil
	case "running":
		return uncertain(id, "Another worker is processing this payment"), nil
	case "unknown":
		return uncertain(id, "A previous attempt has an unknown outcome; reconcile against the provider before paying again"), nil
	case "cancelled":
		return declined("This payment was cancelled"), nil
	case "failed", "reconciled":
		if row["status"] == "failed" || row["reconciledAs"] == "failed" {
			note := "This payment already failed definitively"
			if row["status"] == "reconciled" {
				note = "This payment failed definitively at the provider (reconciled)"
			}
			if s := asString(row["error"]); s != "" {
				note += ": " + s
			}
			return failed(note + ". Start a new operation with a new idempotency key."), nil
		}
		if row["reconciledAs"] != "succeeded" {
			return uncertain(id, "This payment was reconciled without a definite outcome; check the provider before paying again"), nil
		}
	}
	receipt, e := p.Receipt(ctx, id)
	if e != nil {
		return nil, e
	}
	if receipt == nil {
		receipt, e = p.recover(ctx, row, in.Merchant, in.Total, in.Method)
	}
	if e != nil || receipt == nil || receipt["status"] == "unknown" {
		return uncertain(id, "This payment completed, but its receipt is unavailable and the provider could not confirm the outcome; reconcile against the provider before paying again"), nil
	}
	if receipt["status"] == "failed" {
		return failed("The provider reports that this payment failed after it was accepted. Start a new operation with a new idempotency key."), nil
	}
	return object{"result": "already-paid", "receipt": receipt}, nil
}
func reservationID(row object) string { return fmt.Sprintf("%s:%v", row["id"], row["attempt"]) }
func (p *PaymentsEngine) close(ctx context.Context, row object, status string) error {
	if p.Budget == nil {
		return nil
	}
	_, e := p.Budget.Reconcile(ctx, reservationID(row), status)
	if errors.Is(e, ErrBudgetTransition) {
		return nil
	}
	return e
}

// Pay is a trusted-host operation. Authorize the action and resolve prices before calling it.
func (p *PaymentsEngine) Pay(ctx context.Context, in PayInput) (map[string]any, error) {
	if !validPaymentKey(in.IdempotencyKey) || strings.TrimSpace(in.IdempotencyKey) == "" {
		return nil, errors.New("A payment needs a stable idempotency key")
	}
	fp, err := in.Fingerprint()
	if err != nil {
		return nil, err
	}
	id, key, ambiguous, err := p.resolve(ctx, in)
	if err != nil {
		return nil, err
	}
	if ambiguous {
		return uncertain(id, "Both a 2.0.1 and a scoped record exist for this key and owner; reconcile against the provider before paying again"), nil
	}
	args := object{"action": in.Action, "merchant": in.Merchant, "total": MoneyToJSON(in.Total), "fingerprint": fp}
	// A replay reads an existing outcome. Consumed policy, expired mandates
	// or a retired processor must not turn that into a second payment.
	prior, err := p.Journal.Get(ctx, id, &in.Principal)
	if err != nil {
		return nil, err
	}
	if prior != nil {
		hash, e := ag.HashArguments(args)
		if e != nil {
			return nil, e
		}
		if prior["principalId"] != in.Principal.ID || prior["argsHash"] != hash || prior["tool"] != in.Tool {
			return declined("Idempotency key was already used with different terms"), nil
		}
		if prior["status"] != "pending" {
			return p.replay(ctx, prior, in)
		}
	}
	policy := p.Policy
	var decision ag.PolicyDecision
	if policy != nil {
		decision = policy.Decide(in.Tool, in.Principal)
		if decision.Effect == ag.Deny {
			return declined("Policy " + decision.Reason + ": no payment was attempted"), nil
		}
		if decision.Effect == ag.Ask && p.Approvals == nil {
			return declined("Policy " + decision.Reason + ": a human approval is required but no approval channel is configured"), nil
		}
	}
	var proof object
	if p.AP2 != nil {
		if in.Mandates == nil {
			return declined("AP2: fresh Checkout and Payment Mandates are required for this payment"), nil
		}
		proof, err = p.AP2.VerifyPair(ctx, in.Mandates, in.Total, in.Items)
		if err != nil {
			return declined("AP2: " + err.Error()), nil
		}
		if asString(proof["checkoutHash"]) == "" {
			return declined("AP2: missing consent hash"), nil
		}
	}
	method, e := p.Method(in.Method)
	if e != nil {
		return nil, e
	}
	name := method.Capabilities().Name
	if id != "pay:"+in.IdempotencyKey {
		if e := p.Journal.FenceLegacyID(ctx, "pay:"+in.IdempotencyKey); e != nil {
			return nil, e
		}
	}
	begin, e := p.Journal.Begin(ctx, ag.BeginOperationInput{ID: id, Principal: in.Principal, Tool: in.Tool, Args: args, UpstreamIdempotent: method.Idempotent()})
	if errors.Is(e, ag.ErrOperationConflict) {
		return declined("Idempotency key '" + in.IdempotencyKey + "' was already used with different terms"), nil
	}
	if e != nil {
		return nil, e
	}
	row := begin.Record
	if outcome, e := p.replay(ctx, row, in); e != nil || outcome != nil {
		return outcome, e
	}
	if p.Approvals != nil {
		a, e := p.Approvals.Check(ctx, in.Principal, in.Tool, args, ag.ApprovalCheck{Independent: true})
		if e != nil {
			return nil, e
		}
		if a.Kind == "pending" {
			return object{"result": "needs-approval", "approvalId": a.ID, "approvalUrl": a.URL, "fingerprint": fp}, nil
		}
		if a.Kind != "approved" {
			e = p.finish(ctx, row, "failed", "", "approval denied")
			return declined("The payment was denied"), e
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	claimCtx, stopClaim := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	claim, e := p.Journal.Start(claimCtx, id)
	stopClaim()
	if e != nil {
		if errors.Is(e, ag.ErrOperationTransition) {
			return uncertain(id, "Another worker is processing this payment"), nil
		}
		return nil, e
	}
	stored := object{"merchant": in.Merchant, "total": in.Total, "fingerprint": fp, "method": name, "providerKey": key, "idempotencyKey": in.IdempotencyKey}
	if proof != nil {
		stored["ap2"] = proof
	}
	e = p.Store.Set(ctx, termsKey(id), stored, 0)
	if e == nil && proof != nil {
		var claimed bool
		claimed, e = p.claimConsents(ctx, claim, proof)
		if e == nil && !claimed {
			finish, stop := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			defer stop()
			e = errors.Join(p.finish(finish, claim, "failed", "", "consent already redeemed by another payment"), p.releaseConsents(finish, claim, proof))
			return declined("AP2: this signed consent was already redeemed by another payment operation; present fresh mandates"), e
		}
	}
	var reserved *Reservation
	if e == nil && p.Budget != nil {
		reserved, e = p.Budget.Reserve(ctx, Hold{ID: reservationID(claim), PrincipalID: in.Principal.ID, OperationID: id, Amount: in.Total})
		var limit *BudgetExceededError
		if errors.As(e, &limit) {
			finish, stop := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			defer stop()
			e = errors.Join(p.finish(finish, claim, "failed", "", "budget: "+limit.Error()), p.releaseConsents(finish, claim, proof))
			return declined("Spend limit reached: " + limit.Error()), e
		}
	}
	if e == nil {
		e = ctx.Err()
	}
	if e == nil {
		var current object
		current, e = p.Journal.Get(ctx, id, nil)
		if e == nil && (current["status"] != "running" || current["claimToken"] != claim["claimToken"]) {
			finish, stop := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			defer stop()
			return uncertain(id, "Payment operation changed before dispatch; check its status"), errors.Join(p.close(finish, claim, "released"), p.releaseConsents(finish, claim, proof))
		}
	}
	// A store can complete the ownership read after the request was canceled.
	if e == nil {
		e = ctx.Err()
	}
	if e != nil {
		finish, stop := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer stop()
		recoverErr := p.interrupt(finish, claim, proof, reserved)
		return nil, errors.Join(e, recoverErr)
	}
	// A host callback may replace the policy while preparing this claim.
	// Never spend a decision against a different policy or silently skip it.
	policyChanged := policy != p.Policy
	if policyChanged || (policy != nil && !policy.Consume(in.Tool, in.Principal, decision.Rule)) {
		reason := "the permitted use was exhausted by a concurrent call"
		if policyChanged {
			reason = "the payment policy changed before dispatch"
		}
		finish, stop := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer stop()
		e = errors.Join(
			p.finish(finish, claim, "failed", "", "policy: "+reason),
			p.close(finish, claim, "released"),
			p.releaseConsents(finish, claim, proof),
		)
		return declined("Policy: " + reason + "; nothing was dispatched"), e
	}
	result, dispatchErr := dispatch(ctx, method, DispatchInput{OperationID: id, IdempotencyKey: key, Amount: in.Total, Payee: in.Merchant, HandlerID: method.HandlerID(), Description: in.Description})
	// A dropped client must not stop us recording a provider outcome.
	finalize, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	if dispatchErr != nil {
		e = p.finish(finalize, claim, "unknown", "", "dispatch threw")
		return uncertain(id, "The payment result is unknown; it will be reconciled, not retried blindly"), e
	}
	if !result.OK && result.Definitive {
		e = errors.Join(p.finish(finalize, claim, "failed", "", result.Reason), p.close(finalize, claim, "released"), p.releaseConsents(finalize, claim, proof))
		return failed(result.Reason), e
	}
	if !result.OK || result.Status != "captured" && result.Status != "authorized" || result.ProviderReference == "" {
		reason := first(result.Reason, "Unverified dispatch")
		e = p.finish(finalize, claim, "unknown", "", reason)
		return uncertain(id, "Unverified result: "+reason), e
	}
	stored["providerReference"] = result.ProviderReference
	next := "Nothing further is needed."
	if result.Status == "authorized" {
		next = "The payment is authorized; capture completes it."
	}
	receipt := object{"operationId": id, "principalId": in.Principal.ID, "status": result.Status, "payee": in.Merchant, "total": in.Total, "at": stamp(instant(p.Now)), "nextAction": next, "supportReference": id, "providerReference": result.ProviderReference}
	e = retryRecord(finalize, func() error {
		return p.Store.Set(finalize, termsKey(id), stored, 24*time.Hour)
	})
	if e == nil {
		e = retryRecord(finalize, func() error { return p.save(finalize, receipt, key, name) })
	}
	if e == nil {
		e = p.confirm(finalize, claim, in.Total)
	}
	if e == nil {
		e = p.finish(finalize, claim, "succeeded", result.ProviderReference, "")
	}
	if e != nil {
		finish, stop := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer stop()
		recoverErr := p.finish(finish, claim, "unknown", "", "Interrupted while recording the provider outcome")
		return uncertain(id, "Payment evidence could not be saved. Check the provider before paying again."), recoverErr
	}
	if p.Receipts != nil {
		if e = p.Receipts.Save(finalize, maps.Clone(receipt)); e != nil {
			return nil, e
		}
	}
	return object{"result": "paid", "receipt": receipt}, nil
}

// Reconcile asks the original provider for evidence. It never resends a dispatch.
func (p *PaymentsEngine) Reconcile(ctx context.Context, id string) (map[string]any, error) {
	row, e := p.Journal.Get(ctx, id, nil)
	if e != nil {
		return nil, e
	}
	if row == nil {
		return unknown("No operation with that id"), nil
	}
	terms, e := p.load(ctx, termsKey(id))
	if e != nil {
		return nil, e
	}
	if (row["status"] == "running" || row["status"] == "cancelled" && row["cancelledFrom"] == "running") && p.stale(row) {
		var err error
		if row["status"] == "running" {
			_, err = p.Journal.InterruptClaim(ctx, row, true)
		} else {
			err = p.finish(ctx, row, "unknown", "", "A cancelled payment did not report an outcome")
		}
		if err != nil && !errors.Is(err, ag.ErrOperationTransition) {
			return nil, err
		}
		row, e = p.Journal.Get(ctx, id, nil)
		if e != nil {
			return nil, e
		}
	}
	var r object
	switch {
	case row["status"] == "succeeded" || row["status"] == "reconciled" && row["reconciledAs"] == "succeeded":
		known, e := p.Receipt(ctx, id)
		if e != nil {
			return nil, e
		}
		payee := first(asString(terms["merchant"]), asString(known["payee"]))
		total := terms["total"]
		if total == nil {
			total = known["total"]
		}
		if total == nil || payee == "" {
			return unknown("Neither the terms nor a receipt are recorded for this operation; repeat the payment call with the same idempotency key and terms to recover its outcome from the provider"), nil
		}
		r, e = p.recover(ctx, row, payee, total, "")
		if e != nil {
			return unknown("The provider could not be asked"), nil
		}
		if r == nil {
			return unknown("The provider does not know yet; try again later"), nil
		}
	case row["status"] == "unknown":
		if terms == nil {
			return unknown(fmt.Sprintf("Terms were not recorded; support must check the provider by idempotency key '%s'", id)), nil
		}
		key := first(asString(terms["providerKey"]), strings.TrimPrefix(id, "pay:"))
		name := asString(terms["method"])
		ref := asString(terms["providerReference"])
		method, e := p.Method(name)
		if e != nil {
			return nil, e
		}
		proof, e := method.Status(ctx, key, ref)
		if e != nil {
			return nil, e
		}
		switch proof.State {
		case "failed":
			if e = p.finish(ctx, row, "failed", "", proof.Detail); e != nil {
				return nil, e
			}
			return object{"result": "failed", "note": first(proof.Detail, "The provider reports failure")}, errors.Join(p.close(ctx, row, "released"), p.releaseConsents(ctx, row, asObject(terms["ap2"])))
		case "captured", "authorized", "refunded":
			r, e = p.fromEvidence(row, proof, asString(terms["merchant"]), terms["total"], ref)
			if e != nil {
				return nil, e
			}
			if e = p.save(ctx, r, key, name); e != nil {
				return nil, e
			}
			if e = p.confirm(ctx, row, terms["total"]); e != nil {
				return nil, e
			}
			if e = p.finish(ctx, row, "succeeded", ref, ""); e != nil {
				return nil, e
			}
		default:
			return unknown("The provider does not know yet; try again later"), nil
		}
	default:
		return unknown(fmt.Sprintf("Operation is %v, nothing to reconcile", row["status"])), nil
	}
	if p.Receipts != nil {
		if e = p.Receipts.Save(ctx, maps.Clone(r)); e != nil {
			return nil, e
		}
	}
	if r["status"] == "failed" {
		return object{"result": "failed", "note": "The journal recorded success but the provider now reports failure; the recorded outcome was updated and needs review", "receipt": r}, nil
	}
	return object{"result": "succeeded", "note": "Provider reports " + asString(r["status"]), "receipt": r}, nil
}

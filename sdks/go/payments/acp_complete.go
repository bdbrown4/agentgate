package payments

import (
	"context"
	"fmt"
	"log"
	"strings"
	"time"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
)

// ACP 2026-04-17 puts the token in the instrument's credential. A lone
// payment_data.token is accepted for older callers; conflicting credentials
// cannot silently select a payment instrument.
func acpCredential(pd object) (string, bool) {
	legacy, alias := pd["token"]
	if instrument, has := pd["instrument"]; has {
		token := asString(asObject(asObject(instrument)["credential"])["token"])
		return token, strings.TrimSpace(token) != "" && (!alias || legacy == token)
	}
	token := asString(legacy)
	return token, strings.TrimSpace(token) != ""
}

func acpLog(stage, id, operation, token string, cause error) {
	detail := "empty result from merchant"
	if cause != nil {
		detail = cause.Error()
	}
	if token != "" {
		detail = strings.ReplaceAll(detail, token, "[credential]")
	}
	log.Printf("agentgate ACP %s session=%q operation=%q failed: %.512q", stage, id, operation, detail)
}

func acpCall[T any](call func() (T, error)) (out T, err error) {
	defer func() {
		if v := recover(); v != nil {
			err = fmt.Errorf("merchant callback panicked: %v", v)
		}
	}()
	return call()
}

func (r *ACPRecord) paymentKey() string {
	key := fmt.Sprintf("acp:%s:r%d", r.Session["id"], r.Revision)
	if r.PaymentAttempt > 0 {
		key += fmt.Sprintf(":a%d", r.PaymentAttempt)
	}
	return key
}

// acpPayment belongs to one completion attempt. Keep the credential out of
// the durable record and use the journal key from the priced revision.
type acpPayment struct {
	surface          *ACPSurface
	record           *ACPRecord
	handlerID, token string
	input            PayInput
}

func (s *ACPSurface) checkoutMethod(id string) string {
	for _, handler := range s.Merchant.Handlers() {
		if handler["id"] == id {
			if s.Method != nil {
				return s.Method(handler)
			}
			return id
		}
	}
	return ""
}

func (s *ACPSurface) complete(ctx context.Context, g *ag.Gateway, who ag.Principal, rec *ACPRecord, body object, expires time.Time) acpReply {
	session := rec.Session
	switch session["status"] {
	case "completed":
		return acpOK(rec)
	case "canceled":
		return acpError(409, "session_canceled", "The checkout was canceled")
	}

	data := asObject(body["payment_data"])
	handlerID := asString(data["handler_id"])
	token, valid := acpCredential(data)
	if handlerID == "" || !valid {
		return acpError(400, "missing_payment_data", "A handler_id and instrument.credential.token are required", "$.payment_data")
	}
	method := s.checkoutMethod(handlerID)
	if strings.TrimSpace(method) == "" {
		return acpError(400, "unsupported_handler", "Unknown payment handler")
	}

	if buyer, supplied := body["buyer"]; supplied {
		if asObject(buyer) == nil || (session["status"] == "complete_in_progress" && !sameBuyer(session["buyer"], buyer)) {
			return acpError(400, "invalid_buyer", "Invalid or changed checkout buyer")
		}
		session["buyer"] = buyer
	}

	raw := asObject(body["mandates"])
	var mandates object
	checkoutMandate, hasCheckout := raw["checkout"].(string)
	paymentMandate, hasPayment := raw["payment"].(string)
	if hasCheckout && hasPayment {
		if rec.CheckoutJWT == "" {
			return acpError(500, "checkout_not_signed", "The merchant has no signed checkout")
		}
		if jwt, has := raw["checkout_jwt"]; has && jwt != rec.CheckoutJWT {
			return acpError(400, "checkout_mismatch", "The mandates are bound to a different checkout")
		}
		mandates = object{
			"checkout":    checkoutMandate,
			"payment":     paymentMandate,
			"checkoutJwt": rec.CheckoutJWT,
		}
		for k, key := range map[string]string{"open_checkout": "openCheckout", "open_payment": "openPayment"} {
			if value, has := raw[k]; has {
				list, ok := value.([]any)
				if !ok {
					return acpError(400, "ap2_mandate_rejected", "Invalid open mandates")
				}
				mandates[key] = list
			}
		}
	} else if s.Engine.AP2 != nil || s.RequireAP2 {
		return acpError(400, "ap2_mandate_required", "This merchant requires AP2 Checkout and Payment Mandates", "$.mandates")
	}

	total, err := NewMoney(acpTotal(session), s.format())
	if err != nil || total.Minor <= 0 {
		return acpInternal()
	}
	payment := acpPayment{
		surface:   s,
		record:    rec,
		handlerID: handlerID,
		token:     token,
		input: PayInput{
			Principal:      who,
			Action:         "checkout:complete",
			Merchant:       s.Merchant.Name,
			Method:         method,
			Tool:           "acp__checkout_complete",
			Total:          total,
			Mandates:       mandates,
			IdempotencyKey: rec.paymentKey(),
			Description:    fmt.Sprintf("ACP checkout %s revision %d", asString(session["id"]), rec.Revision),
		},
	}
	return payment.dispatch(ctx, g, expires)
}

func sameBuyer(stored, supplied any) bool {
	known, err := digest(stored)
	if err != nil {
		return false
	}
	incoming, err := digest(supplied)
	return err == nil && known == incoming
}

// Each merchant callback receives a snapshot of the current checkout.
// Mutations to one callback's input must not change later callbacks or storage.
func (p *acpPayment) tokenInput() (ACPTokenInput, error) {
	input := ACPTokenInput{
		HandlerID: p.handlerID, Token: p.token,
		PrincipalID: p.input.Principal.ID, Amount: p.input.Total,
	}
	if err := decode(p.record.Session, &input.Session); err != nil {
		return ACPTokenInput{}, err
	}
	return input, nil
}

func (p *acpPayment) dispatch(ctx context.Context, g *ag.Gateway, expires time.Time) acpReply {
	s, rec := p.surface, p.record
	session := rec.Session
	if rec.Redemption == nil && s.Merchant.ValidateToken != nil {
		input, err := p.tokenInput()
		if err != nil {
			return acpInternal()
		}
		if err := s.Merchant.ValidateToken(ctx, input); err != nil {
			return acpError(400, "invalid_payment_token", "The payment token is invalid for this checkout")
		}
	}

	var lines []ACPPricedItem
	if decode(session["line_items"], &lines) != nil || len(lines) == 0 || len(lines) > 500 {
		return acpInternal()
	}
	p.input.Items = make([]Item, 0, len(lines))
	for _, line := range lines {
		unit := Money{Minor: line.UnitAmount, Format: s.format()}
		p.input.Items = append(p.input.Items, Item{ID: line.ID, Quantity: line.Quantity, Unit: unit})
	}

	previous := asString(session["status"])
	if previous == "complete_in_progress" && !instant(s.Now).Before(expires) {
		state, err := p.attemptState(ctx)
		if err != nil {
			return acpInternal()
		}
		if state != attemptMayHaveDispatched {
			session["status"] = "expired"
			if err := s.Save(ctx, rec); err != nil {
				return acpSaveError(err)
			}
			return acpError(409, "session_expired", "The checkout expired before payment")
		}
	}
	session["status"], session["updated_at"] = "complete_in_progress", stamp(instant(s.Now))
	if err := s.Save(ctx, rec); err != nil {
		return acpSaveError(err)
	}
	var out object
	err := ownsACP(ctx)
	if err == nil {
		out, err = acpCall(func() (object, error) { return s.Engine.Pay(ctx, p.input) })
	}

	// A client disconnect cannot undo dispatch. Bound the work that records
	// provider evidence, redeems the token and creates an order independently.
	finish, cancel := paymentCleanupContext(ctx)
	defer cancel()
	if err != nil {
		acpLog("payment", asString(session["id"]), p.input.IdempotencyKey, p.token, err)
		if p.restoreEditable(finish) {
			if previous == "complete_in_progress" {
				previous = "ready_for_payment"
			}
			session["status"], session["updated_at"] = previous, stamp(instant(s.Now))
			if err := s.Save(finish, rec); err != nil {
				return acpSaveError(err)
			}
		}
		return acpError(502, "payment_engine_error", "The payment could not be processed")
	}
	return p.applyOutcome(finish, g, out)
}

// A session with an interrupted completion may represent a real payment.
// Only journal evidence can distinguish a new request from recovery.
type checkoutAttempt uint8

const (
	attemptMayHaveDispatched checkoutAttempt = iota
	attemptUnpaid
	attemptFailed
)

func (p *acpPayment) attemptState(ctx context.Context) (checkoutAttempt, error) {
	engine := p.surface.Engine
	id, _, ambiguous, err := engine.resolve(ctx, p.input)
	if err != nil || ambiguous {
		return attemptMayHaveDispatched, err
	}
	row, err := engine.Journal.Get(ctx, id, nil)
	if err != nil {
		return attemptMayHaveDispatched, err
	}
	if row == nil {
		return attemptUnpaid, nil
	}
	if row["principalId"] != p.input.Principal.ID || row["tool"] != p.input.Tool {
		return attemptMayHaveDispatched, nil
	}
	switch {
	case row["status"] == "pending":
		return attemptUnpaid, nil
	case row["status"] == "failed",
		row["status"] == "cancelled" && row["cancelledFrom"] != "running",
		row["status"] == "reconciled" && row["reconciledAs"] == "failed":
		return attemptFailed, nil
	default:
		return attemptMayHaveDispatched, nil
	}
}

func (p *acpPayment) restoreEditable(ctx context.Context) bool {
	state, err := p.attemptState(ctx)
	if err != nil || state == attemptMayHaveDispatched {
		return false
	}
	if state == attemptFailed {
		p.record.PaymentAttempt++
	}
	return true
}

func (p *acpPayment) mark(ctx context.Context, status, code, msg string, res acpReply) acpReply {
	s, rec := p.surface, p.record
	session := rec.Session
	line := object{"type": "error", "code": code, "content_type": "plain", "content": msg}
	if code == "approval_required" {
		line["resolution"] = "requires_buyer_review"
	}
	session["status"] = status
	session["updated_at"] = stamp(instant(s.Now))
	session["messages"] = []object{line}
	session["links"] = []object{}
	if e := s.Save(ctx, rec); e != nil {
		return acpSaveError(e)
	}
	if res.body == nil {
		res.body = rec.body()
	}
	return res
}

func (p *acpPayment) applyOutcome(ctx context.Context, g *ag.Gateway, out object) acpReply {
	note := asString(out["note"])
	switch out["result"] {
	case "needs-approval":
		url := asString(out["approvalUrl"])
		return p.mark(ctx, "pending_approval", "approval_required",
			"A human must approve this payment at "+url+" - then retry complete with the same Idempotency-Key.",
			acpReply{status: 202, headers: map[string]string{"Location": url}})
	case "needs-reconcile":
		op := asString(out["operationId"])
		return p.mark(ctx, "complete_in_progress", "intervention_required",
			"The payment outcome is unknown (operation "+op+"). Check the payment status before proceeding.", acpReply{status: 409})
	case "declined", "failed":
		status := "complete_in_progress"
		if p.restoreEditable(ctx) {
			status = "ready_for_payment"
		}
		if out["result"] == "failed" {
			return p.mark(ctx, status, "invalid", note, acpError(502, "payment_failed", note))
		}
		r := acpError(402, "payment_declined", note)
		if strings.HasPrefix(note, "AP2:") {
			r = acpError(400, "ap2_mandate_rejected", note)
		}
		return p.mark(ctx, status, "payment_declined", note, r)
	case "paid", "already-paid":
		return p.fulfill(ctx, g, asObject(out["receipt"]))
	default:
		return acpInternal()
	}
}

func (p *acpPayment) fulfill(ctx context.Context, g *ag.Gateway, receipt object) acpReply {
	s, rec := p.surface, p.record
	session := rec.Session
	id := asString(session["id"])
	op := asString(receipt["operationId"])
	if receipt["status"] == "refunded" {
		const message = "The payment was refunded. No order was created."
		return p.mark(ctx, "canceled", "payment_declined", message, acpError(409, "payment_refunded", message))
	}
	if op == "" || (receipt["status"] != "captured" && receipt["status"] != "authorized") {
		return acpInternal()
	}
	paid, err := AssertMoney(receipt["total"], false, nil)
	if err != nil || paid != p.input.Total {
		return p.mark(ctx, "complete_in_progress", "intervention_required",
			"The payment amount does not match the checkout total. Reconcile before fulfilling this order. Do not pay again.",
			acpReply{status: 409})
	}
	if rec.Redemption == nil {
		if ownsACP(ctx) != nil {
			return acpInternal()
		}
		input, err := p.tokenInput()
		if err != nil {
			return acpInternal()
		}
		ref, err := acpCall(func() (string, error) { return s.Merchant.RedeemToken(ctx, input) })
		if err != nil || ref == "" {
			acpLog("redemption", id, op, p.token, err)
			return p.mark(ctx, "complete_in_progress", "intervention_required",
				"Payment succeeded ("+op+") but the payment token could not be redeemed. Retry complete to recover.",
				acpError(500, "redemption_failed", "The payment token could not be redeemed"))
		}
		rec.Redemption = object{"reference": ref}
		if err := retryRecord(ctx, func() error { return s.Save(ctx, rec) }); err != nil {
			return acpInternal()
		}
	}
	if rec.Order == nil {
		if ownsACP(ctx) != nil {
			return acpInternal()
		}
		input := ACPOrderInput{Reference: asString(rec.Redemption["reference"]), OperationID: op}
		if err := decode(session, &input.Session); err != nil {
			return acpInternal()
		}
		order, err := acpCall(func() (object, error) {
			return s.Merchant.CreateOrder(ctx, input)
		})
		if err != nil || asString(order["id"]) == "" {
			acpLog("order", id, op, p.token, err)
			return p.mark(ctx, "complete_in_progress", "intervention_required",
				"Payment succeeded ("+op+") but the order could not be created. Recover with the same Idempotency-Key.",
				acpError(500, "order_failed", "The order could not be created"))
		}
		rec.Order = order
	}
	session["status"] = "completed"
	session["messages"] = []object{}
	session["links"] = []object{}
	session["updated_at"] = stamp(instant(s.Now))
	if err := retryRecord(ctx, func() error { return s.Save(ctx, rec) }); err != nil {
		return acpInternal()
	}
	g.Emit(object{"type": "tool_call", "tool": "acp__checkout_complete", "agent": p.input.Principal.Name, "ok": true})
	return acpOK(rec)
}

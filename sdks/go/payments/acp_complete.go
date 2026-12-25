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

// A processor error can occur before or after dispatch. Only a missing,
// pending or definitively failed operation allows cart edits again.
func (s *ACPSurface) attempt(ctx context.Context, in PayInput) (editable, failed bool) {
	id, _, ambiguous, err := s.Engine.resolve(ctx, in)
	if err != nil || ambiguous {
		return false, false
	}
	row, err := s.Engine.Journal.Get(ctx, id, nil)
	if err != nil || row != nil && row["principalId"] != in.Principal.ID {
		return false, false
	}
	failed = row["status"] == "failed" || row["status"] == "cancelled" && row["cancelledFrom"] != "running" || row["status"] == "reconciled" && row["reconciledAs"] == "failed"
	return failed || row == nil || row["status"] == "pending", failed
}

func (s *ACPSurface) complete(ctx context.Context, g *ag.Gateway, who ag.Principal, rec *ACPRecord, body object) acpReply {
	session := rec.Session
	previous := asString(session["status"])
	switch previous {
	case "completed":
		return acpOK(rec)
	case "canceled":
		return acpError(409, "session_canceled", "The checkout was canceled")
	}
	id := asString(session["id"])
	recovering := previous == "complete_in_progress"
	pd := asObject(body["payment_data"])
	handlerID := asString(pd["handler_id"])
	token, valid := acpCredential(pd)
	if handlerID == "" || !valid {
		return acpError(400, "missing_payment_data", "A handler_id and instrument.credential.token are required", "$.payment_data")
	}
	var handler object
	for _, h := range s.Merchant.Handlers() {
		if h["id"] == handlerID {
			handler = h
			break
		}
	}
	if handler == nil {
		return acpError(400, "unsupported_handler", "Unknown payment handler")
	}
	method := handlerID
	if s.Method != nil {
		method = s.Method(handler)
	}
	if strings.TrimSpace(method) == "" {
		return acpError(400, "unsupported_handler", "Unknown payment handler")
	}
	if buyer, has := body["buyer"]; has {
		known, _ := digest(session["buyer"])
		supplied, _ := digest(buyer)
		if asObject(buyer) == nil || recovering && known != supplied {
			return acpError(400, "invalid_buyer", "Invalid or changed checkout buyer")
		}
		session["buyer"] = buyer
	}
	raw := asObject(body["mandates"])
	var mandates object
	checkout, hasCheckout := raw["checkout"].(string)
	payment, hasPayment := raw["payment"].(string)
	if hasCheckout && hasPayment {
		if rec.CheckoutJWT == "" {
			return acpError(500, "checkout_not_signed", "The merchant has no signed checkout")
		}
		if jwt, has := raw["checkout_jwt"]; has && jwt != rec.CheckoutJWT {
			return acpError(400, "checkout_mismatch", "The mandates are bound to a different checkout")
		}
		mandates = object{"checkout": checkout, "payment": payment, "checkoutJwt": rec.CheckoutJWT}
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
	tokenInput := func() ACPTokenInput {
		var copy object
		_ = decode(session, &copy)
		return ACPTokenInput{handlerID, token, who.ID, total, copy}
	}
	if rec.Redemption == nil && s.Merchant.ValidateToken != nil && s.Merchant.ValidateToken(ctx, tokenInput()) != nil {
		return acpError(400, "invalid_payment_token", "The payment token is invalid for this checkout")
	}
	var lines []ACPPricedItem
	if decode(session["line_items"], &lines) != nil || len(lines) == 0 || len(lines) > 500 {
		return acpInternal()
	}
	in := PayInput{Principal: who, Action: "checkout:complete", Merchant: s.Merchant.Name, Method: method, Tool: "acp__checkout_complete",
		Total: total, Mandates: mandates, IdempotencyKey: rec.paymentKey(),
		Description: fmt.Sprintf("ACP checkout %s revision %d", id, rec.Revision)}
	for _, l := range lines {
		in.Items = append(in.Items, Item{ID: l.ID, Quantity: l.Quantity, Unit: Money{Minor: l.UnitAmount, Format: s.format()}})
	}
	session["status"], session["updated_at"] = "complete_in_progress", stamp(instant(s.Now))
	if err = s.Save(ctx, rec); err != nil {
		return acpSaveError(err)
	}
	var out object
	if err = ownsACP(ctx); err == nil {
		out, err = acpCall(func() (object, error) { return s.Engine.Pay(ctx, in) })
	}
	// Once the provider may have accepted the request, client disconnects
	// must not discard the token redemption or prevent order creation.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	if err != nil {
		acpLog("payment", id, in.IdempotencyKey, token, err)
		if editable, failed := s.attempt(ctx, in); editable {
			if failed {
				rec.PaymentAttempt++
			}
			if recovering {
				previous = "ready_for_payment"
			}
			session["status"], session["updated_at"] = previous, stamp(instant(s.Now))
			if err = s.Save(ctx, rec); err != nil {
				return acpSaveError(err)
			}
		}
		return acpError(502, "payment_engine_error", "The payment could not be processed")
	}
	mark := func(status, code, msg string, res acpReply) acpReply {
		line := object{"type": "error", "code": code, "content_type": "plain", "content": msg}
		if code == "approval_required" {
			line["resolution"] = "requires_buyer_review"
		}
		session["status"], session["updated_at"], session["messages"], session["links"] = status, stamp(instant(s.Now)), []object{line}, []object{}
		if e := s.Save(ctx, rec); e != nil {
			return acpSaveError(e)
		}
		if res.body == nil {
			res.body = rec.body()
		}
		return res
	}
	note := asString(out["note"])
	switch out["result"] {
	case "needs-approval":
		url := asString(out["approvalUrl"])
		return mark("pending_approval", "approval_required", "A human must approve this payment at "+url+" - then retry complete with the same Idempotency-Key.",
			acpReply{status: 202, headers: map[string]string{"Location": url}})
	case "needs-reconcile":
		op := asString(out["operationId"])
		return mark("complete_in_progress", "intervention_required", "The payment outcome is unknown (operation "+op+"). Check the payment status before proceeding.", acpReply{status: 409})
	case "declined", "failed":
		status := "complete_in_progress"
		if editable, failed := s.attempt(ctx, in); editable {
			if failed {
				rec.PaymentAttempt++
			}
			status = "ready_for_payment"
		}
		if out["result"] == "failed" {
			return mark(status, "invalid", note, acpError(502, "payment_failed", note))
		}
		r := acpError(402, "payment_declined", note)
		if strings.HasPrefix(note, "AP2:") {
			r = acpError(400, "ap2_mandate_rejected", note)
		}
		return mark(status, "payment_declined", note, r)
	case "paid", "already-paid":
	default:
		return acpInternal()
	}
	receipt := asObject(out["receipt"])
	op := asString(receipt["operationId"])
	if receipt["status"] == "refunded" {
		return mark("canceled", "payment_declined", "The payment was refunded. No order was created.", acpError(409, "payment_refunded", "The payment was refunded. No order was created."))
	}
	if op == "" || receipt["status"] != "captured" && receipt["status"] != "authorized" {
		return acpInternal()
	}
	if rec.Redemption == nil {
		if ownsACP(ctx) != nil {
			return acpInternal()
		}
		ref, e := acpCall(func() (string, error) { return s.Merchant.RedeemToken(ctx, tokenInput()) })
		if e != nil || ref == "" {
			acpLog("redemption", id, op, token, e)
			return mark("complete_in_progress", "intervention_required", "Payment succeeded ("+op+") but the payment token could not be redeemed. Retry complete to recover.",
				acpError(500, "redemption_failed", "The payment token could not be redeemed"))
		}
		rec.Redemption = object{"reference": ref}
		if err = retryRecord(ctx, func() error { return s.Save(ctx, rec) }); err != nil {
			return acpInternal()
		}
	}
	if rec.Order == nil {
		if ownsACP(ctx) != nil {
			return acpInternal()
		}
		order, e := acpCall(func() (object, error) {
			return s.Merchant.CreateOrder(ctx, ACPOrderInput{tokenInput().Session, asString(rec.Redemption["reference"]), op})
		})
		if e != nil || asString(order["id"]) == "" {
			acpLog("order", id, op, token, e)
			return mark("complete_in_progress", "intervention_required", "Payment succeeded ("+op+") but the order could not be created. Recover with the same Idempotency-Key.",
				acpError(500, "order_failed", "The order could not be created"))
		}
		rec.Order = order
	}
	session["status"], session["messages"], session["links"], session["updated_at"] = "completed", []object{}, []object{}, stamp(instant(s.Now))
	if err = retryRecord(ctx, func() error { return s.Save(ctx, rec) }); err != nil {
		return acpInternal()
	}
	g.Emit(object{"type": "tool_call", "tool": "acp__checkout_complete", "agent": who.Name, "ok": true})
	return acpOK(rec)
}

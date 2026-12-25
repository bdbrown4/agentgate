// Experimental ACP merchant checkout. Nothing is registered until MountACP.
package payments

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
	"github.com/bdbrown4/agentgate/sdks/go/state"
)

const ACPSnapshot = "2026-04-17"

func ACPSupportedVersions() []string { return []string{ACPSnapshot, "2026-01-16"} }

type ACPItem struct {
	ID       string `json:"id"`
	Quantity int    `json:"quantity"`
}
type ACPPricedItem struct {
	ACPItem
	Name       string `json:"name,omitempty"`
	UnitAmount int64  `json:"unit_amount"`
}
type ACPTotals struct {
	Currency                                 string
	Subtotal, Tax, Shipping, Discount, Total int64
}
type ACPTokenInput struct {
	HandlerID, Token, PrincipalID string
	Amount                        Money
	Session                       map[string]any
}
type ACPOrderInput struct {
	Session                map[string]any
	Reference, OperationID string
}

// ACPMerchantHost owns inventory and settlement. Keep redeem/create idempotent
// by session ID and operation ID in case recovery follows a storage outage.
type ACPMerchantHost struct {
	Name, Currency     string
	LineItems          func(context.Context, []ACPItem) ([]ACPPricedItem, error)
	Totals             func(context.Context, []ACPPricedItem) (ACPTotals, error)
	Handlers           func() []map[string]any
	FulfillmentOptions func() []map[string]any
	ValidateToken      func(context.Context, ACPTokenInput) error
	RedeemToken        func(context.Context, ACPTokenInput) (string, error)
	SignCheckout       func(context.Context, map[string]any) (string, error)
	CreateOrder        func(context.Context, ACPOrderInput) (map[string]any, error)
	GetOrder           func(context.Context, string) (map[string]any, error)
}
type ACPSurface struct {
	Engine                     *PaymentsEngine
	Merchant                   *ACPMerchantHost
	Store                      state.Store
	Prefix                     string
	RequireAP2                 bool
	Method                     func(map[string]any) string
	Now                        func() time.Time
	SessionTTL, IdempotencyTTL time.Duration
}
type ACPRecord struct {
	Session     object `json:"session"`
	PrincipalID string `json:"principalId"`
	Revision    int    `json:"revision"`
	CreatedAt   int64  `json:"createdAt"`
	CheckoutJWT string `json:"checkoutJwt,omitempty"`
	Order       object `json:"order,omitempty"`
	Redemption  object `json:"redemption,omitempty"`
}

func (s *ACPSurface) Load(ctx context.Context, id string) (*ACPRecord, error) {
	v, e := s.Store.Get(ctx, "acp:session:"+id)
	if e != nil || v == nil {
		return nil, e
	}
	var rec ACPRecord
	if e = decode(v, &rec); e != nil {
		return nil, e
	}
	if rec.Session["id"] != id {
		return nil, errors.New("invalid checkout")
	}
	return &rec, nil
}
func (s *ACPSurface) Save(ctx context.Context, rec *ACPRecord) error {
	return s.Store.Set(ctx, "acp:session:"+asString(rec.Session["id"]), rec, s.SessionTTL)
}
func (r *ACPRecord) body() object {
	v := maps.Clone(r.Session)
	if r.CheckoutJWT != "" {
		v["ap2_checkout_jwt"] = r.CheckoutJWT
	}
	if r.Order != nil {
		v["order"] = r.Order
	}
	return v
}

type acpReply struct {
	status  int
	body    object
	headers map[string]string
	cache   bool
}

func acpError(status int, code, message string, param ...string) acpReply {
	kind := "invalid_request"
	if status >= 500 {
		kind = "processing_error"
	}
	v := object{"type": kind, "code": code, "message": message}
	if len(param) > 0 {
		v["param"] = param[0]
	}
	return acpReply{status, v, map[string]string{}, false}
}
func acpBusy() acpReply {
	r := acpError(409, "idempotency_in_flight", "A request with this Idempotency-Key is currently being processed")
	r.headers["Retry-After"] = "1"
	return r
}
func acpInternal() acpReply {
	return acpError(500, "processing_error", "The merchant could not persist the checkout")
}
func acpOK(rec *ACPRecord) acpReply { return acpReply{200, rec.body(), map[string]string{}, true} }
func acpLine(kind, text string, n int64) object {
	return object{"type": kind, "display_text": text, "amount": n}
}
func acpTotal(v object) int64 {
	var a []struct {
		Type   string `json:"type"`
		Amount int64  `json:"amount"`
	}
	if decode(v["totals"], &a) == nil {
		for _, line := range a {
			if line.Type == "total" {
				return line.Amount
			}
		}
	}
	return 0
}
func (s *ACPSurface) format() MoneyFormat { return MoneyFormat{Code: s.Merchant.Currency, Decimals: 2} }

var errPrice = errors.New("the checkout could not be priced")

func (s *ACPSurface) price(ctx context.Context, raw any) ([]object, []object, ACPTotals, error) {
	var input []object
	var zero ACPTotals
	if decode(raw, &input) != nil || len(input) == 0 {
		return nil, nil, zero, errPrice
	}
	// Decode exact JSON keys, since encoding/json otherwise accepts
	// case-insensitive aliases and lets a later alias override the buyer.
	items := make([]ACPItem, 0, len(input))
	want := map[ACPItem]int{}
	for _, row := range input {
		i := ACPItem{ID: asString(row["id"])}
		if i.ID == "" || decode(row["quantity"], &i.Quantity) != nil || i.Quantity < 1 || i.Quantity > 1000 {
			return nil, nil, zero, errPrice
		}
		items = append(items, i)
		want[i]++
	}
	lines, e := s.Merchant.LineItems(ctx, items)
	if e != nil || len(lines) != len(items) {
		return nil, nil, zero, errPrice
	}
	subtotal := int64(0)
	priced := make([]object, 0, len(lines))
	const limit = 9007199254740991
	for _, l := range lines {
		if want[l.ACPItem] < 1 || l.UnitAmount < 0 || l.UnitAmount > (limit-subtotal)/int64(l.Quantity) {
			return nil, nil, zero, errPrice
		}
		want[l.ACPItem]--
		n := l.UnitAmount * int64(l.Quantity)
		subtotal += n
		row := object{"id": l.ID, "item": object{"id": l.ID}, "quantity": l.Quantity, "unit_amount": l.UnitAmount,
			"totals": []object{acpLine("items_base_amount", "Item(s) total", n), acpLine("total", "Total", n)}}
		if l.Name != "" {
			row["name"] = l.Name
		}
		priced = append(priced, row)
	}
	t, e := s.Merchant.Totals(ctx, lines)
	if e != nil || t.Currency != s.Merchant.Currency || t.Subtotal != subtotal || t.Total <= 0 {
		return nil, nil, zero, errPrice
	}
	for _, n := range []int64{t.Shipping, t.Discount, t.Total, t.Tax} {
		if n < 0 || n > limit {
			return nil, nil, zero, errPrice
		}
	}
	if t.Total != subtotal+t.Tax+t.Shipping-t.Discount {
		return nil, nil, zero, errPrice
	}
	amounts := []object{acpLine("items_base_amount", "Item(s) total", subtotal)}
	if t.Discount != 0 {
		amounts = append(amounts, acpLine("discount", "Discount", -t.Discount))
	}
	amounts = append(amounts, acpLine("subtotal", "Subtotal", subtotal-t.Discount))
	if t.Shipping != 0 {
		amounts = append(amounts, acpLine("fulfillment", "Fulfillment", t.Shipping))
	}
	if t.Tax != 0 {
		amounts = append(amounts, acpLine("tax", "Tax", t.Tax))
	}
	amounts = append(amounts, acpLine("total", "Total", t.Total))
	return priced, amounts, t, nil
}

func (s *ACPSurface) quote(ctx context.Context, rec *ACPRecord, body object, create bool) acpReply {
	session := rec.Session
	raw := body["line_items"]
	if raw == nil && !create {
		raw = session["line_items"]
	}
	lines, totals, t, e := s.price(ctx, raw)
	if e != nil {
		return acpError(400, "invalid_checkout", errPrice.Error())
	}
	if !create {
		next, _ := digest(lines)
		before, _ := digest(session["line_items"])
		if next != before || acpTotal(session) != t.Total {
			rec.Revision++
			rec.Order = nil
			session["links"] = []object{}
			session["messages"] = []object{{"type": "warning", "code": "price_change", "content_type": "plain",
				"content": "The total changed: a previous approval or payment attempt no longer applies to these terms."}}
		}
		if choices, ok := body["selected_fulfillment_options"].([]any); ok {
			session["selected_fulfillment_options"] = choices
		}
		session["updated_at"] = stamp(instant(s.Now))
	}
	for _, key := range []string{"buyer", "fulfillment_details"} {
		if v, ok := body[key]; ok && (!create || v != nil) {
			session[key] = v
		}
	}
	session["status"] = "ready_for_payment"
	if len(s.Merchant.Handlers()) == 0 {
		session["status"] = "not_ready_for_payment"
	}
	session["line_items"], session["totals"] = lines, totals
	rec.CheckoutJWT = ""
	if sign := s.Merchant.SignCheckout; sign != nil {
		signed := make([]object, 0, len(lines))
		for _, l := range lines {
			signed = append(signed, object{"id": l["id"], "quantity": l["quantity"], "unit_amount": l["unit_amount"],
				"subtotal": l["unit_amount"].(int64) * int64(l["quantity"].(int))})
		}
		rec.CheckoutJWT, e = sign(ctx, object{"id": session["id"], "currency": session["currency"], "merchant": s.Merchant.Name,
			"line_items": signed, "revision": rec.Revision, "total": t.Total})
		if e != nil {
			return acpError(400, "invalid_checkout", "Unable to sign checkout")
		}
	}
	if s.Save(ctx, rec) != nil {
		return acpInternal()
	}
	return acpOK(rec)
}

func (s *ACPSurface) create(ctx context.Context, uid string, body object, idem, requestID string) acpReply {
	if _, ok := body["line_items"].([]any); !ok {
		return acpError(400, "missing_line_items", "line_items is required", "$.line_items")
	}
	ts := instant(s.Now)
	options := []object{}
	if s.Merchant.FulfillmentOptions != nil {
		options = s.Merchant.FulfillmentOptions()
	}
	handlers := s.Merchant.Handlers()
	if handlers == nil {
		handlers = []object{}
	}
	session := object{"id": "cs_" + rand.Text(), "protocol": object{"version": ACPSnapshot}, "currency": s.Merchant.Currency,
		"created_at": stamp(ts), "updated_at": stamp(ts), "expires_at": stamp(ts.Add(s.SessionTTL)),
		"messages": []object{}, "links": []object{}, "fulfillment_options": options, "capabilities": object{"payment": object{"handlers": handlers}}}
	if v := body["metadata"]; v != nil {
		session["metadata"] = v
	}
	rec := &ACPRecord{Session: session, PrincipalID: uid, Revision: 1, CreatedAt: ts.UnixMilli()}
	reply := s.quote(ctx, rec, body, true)
	if reply.status == 200 {
		reply.status = 201
		reply.headers["Idempotency-Key"] = idem
		if requestID != "" {
			reply.headers["Request-Id"] = requestID
		}
	}
	return reply
}

func (s *ACPSurface) complete(ctx context.Context, g *ag.Gateway, who ag.Principal, rec *ACPRecord, body object) acpReply {
	session := rec.Session
	switch session["status"] {
	case "completed":
		return acpOK(rec)
	case "canceled":
		return acpError(409, "session_canceled", "The checkout was canceled")
	}
	pd := asObject(body["payment_data"])
	handlerID, token := asString(pd["handler_id"]), asString(pd["token"])
	if handlerID == "" || token == "" {
		return acpError(400, "missing_payment_data", "payment_data with handler_id and token is required", "$.payment_data")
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
			if a, ok := raw[k].([]any); ok {
				mandates[key] = a
			}
		}
	} else if s.Engine.AP2 != nil || s.RequireAP2 {
		return acpError(400, "ap2_mandate_required", "This merchant requires AP2 Checkout and Payment Mandates", "$.mandates")
	}
	total, e := NewMoney(acpTotal(session), s.format())
	if e != nil || total.Minor <= 0 {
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
	if decode(session["line_items"], &lines) != nil || len(lines) == 0 {
		return acpInternal()
	}
	method := handlerID
	if s.Method != nil {
		method = s.Method(handler)
	}
	in := PayInput{Principal: who, Action: "checkout:complete", Merchant: s.Merchant.Name, Method: method, Tool: "acp__checkout_complete",
		Total: total, Mandates: mandates, IdempotencyKey: fmt.Sprintf("acp:%s:r%d", session["id"], rec.Revision),
		Description: fmt.Sprintf("ACP checkout %s revision %d", session["id"], rec.Revision)}
	for _, l := range lines {
		in.Items = append(in.Items, Item{ID: l.ID, Quantity: l.Quantity, Unit: Money{Minor: l.UnitAmount, Format: s.format()}})
	}
	recovering := session["status"] == "complete_in_progress"
	session["status"], session["updated_at"] = "complete_in_progress", stamp(instant(s.Now))
	if s.Save(ctx, rec) != nil {
		return acpInternal()
	}
	mark := func(status, code, msg string, res acpReply) acpReply {
		if recovering && (code == "payment_declined" || code == "approval_required") {
			status = "complete_in_progress"
		}
		line := object{"type": "error", "code": code, "content_type": "plain", "content": msg}
		if code == "approval_required" {
			line["resolution"] = "requires_buyer_review"
		}
		session["status"], session["updated_at"], session["messages"] = status, stamp(instant(s.Now)), []object{line}
		if s.Save(ctx, rec) != nil {
			return acpInternal()
		}
		if res.body == nil {
			res.body = rec.body()
		}
		return res
	}
	out, e := s.Engine.Pay(ctx, in)
	if e != nil {
		return acpError(502, "payment_engine_error", "The payment could not be processed")
	}
	note := asString(out["note"])
	switch out["result"] {
	case "needs-approval":
		url := asString(out["approvalUrl"])
		session["links"] = []object{{"type": "approval", "url": url}}
		return mark("pending_approval", "approval_required", "A human must approve this payment at "+url+" - then retry complete with the same Idempotency-Key.",
			acpReply{status: 202, headers: map[string]string{"Location": url}})
	case "needs-reconcile":
		id := asString(out["operationId"])
		r := mark("complete_in_progress", "intervention_required", "The payment outcome is unknown (operation "+id+"). It will be reconciled before any new payment; do not pay again.", acpReply{status: 409})
		if r.status == 409 {
			r.body["operation_id"] = id
		}
		return r
	case "declined":
		r := acpError(402, "payment_declined", note)
		if strings.HasPrefix(note, "AP2:") {
			r = acpError(400, "ap2_mandate_rejected", note)
		}
		return mark("ready_for_payment", "payment_declined", note, r)
	case "failed":
		return mark("ready_for_payment", "invalid", note, acpError(502, "payment_failed", note))
	case "paid", "already-paid":
	default:
		return acpInternal()
	}
	op := asString(asObject(out["receipt"])["operationId"])
	if op == "" {
		return acpInternal()
	}
	if rec.Redemption == nil {
		ref, e := s.Merchant.RedeemToken(ctx, tokenInput())
		if e != nil || ref == "" {
			return mark("complete_in_progress", "intervention_required", "Payment succeeded ("+op+") but the payment token could not be redeemed. Retry complete to recover.",
				acpError(500, "redemption_failed", "The payment token could not be redeemed"))
		}
		rec.Redemption = object{"reference": ref}
		if s.Save(ctx, rec) != nil {
			return acpInternal()
		}
	}
	if rec.Order == nil {
		order, e := s.Merchant.CreateOrder(ctx, ACPOrderInput{tokenInput().Session, asString(rec.Redemption["reference"]), op})
		if e != nil || asString(order["id"]) == "" {
			return mark("complete_in_progress", "intervention_required", "Payment succeeded ("+op+") but the order could not be created. Recover with the same Idempotency-Key.",
				acpError(500, "order_failed", "The order could not be created"))
		}
		rec.Order = order
	}
	session["status"], session["messages"], session["links"], session["updated_at"] = "completed", []object{}, []object{}, stamp(instant(s.Now))
	if s.Save(ctx, rec) != nil {
		return acpInternal()
	}
	g.Emit(object{"type": "tool_call", "tool": "acp__checkout_complete", "agent": who.Name, "ok": true})
	return acpOK(rec)
}

func (s *ACPSurface) mutate(ctx context.Context, g *ag.Gateway, who ag.Principal, rec *ACPRecord, action string, body object) acpReply {
	session := rec.Session
	ts := instant(s.Now)
	closed := session["status"] == "completed" || session["status"] == "canceled"
	expires, e := time.Parse(time.RFC3339Nano, asString(session["expires_at"]))
	if e != nil {
		return acpInternal()
	}
	if ts.After(expires) && !closed {
		session["status"] = "expired"
		if s.Save(ctx, rec) != nil {
			return acpInternal()
		}
		res := acpError(409, "session_expired", fmt.Sprintf("Checkout session '%s' expired", session["id"]))
		res.cache = true
		return res
	}
	if action == "complete" {
		return s.complete(ctx, g, who, rec, body)
	}
	if session["status"] == "complete_in_progress" {
		return acpError(409, "payment_in_progress", "A payment is in progress or awaiting reconciliation")
	}
	if action == "cancel" {
		if session["status"] == "completed" {
			return acpError(409, "session_completed", "The checkout already completed; a refund is a separate operation")
		}
		if session["status"] != "canceled" {
			session["status"], session["updated_at"] = "canceled", stamp(ts)
			if s.Save(ctx, rec) != nil {
				return acpInternal()
			}
		}
		return acpOK(rec)
	}
	if closed {
		return acpError(409, "session_closed", "The checkout is closed")
	}
	return s.quote(ctx, rec, body, false)
}

func (s *ACPSurface) dispatch(g *ag.Gateway, r *http.Request, who ag.Principal) acpReply {
	ctx := r.Context()
	version := r.Header.Get("API-Version")
	if version == "" {
		return acpError(400, "api_version_required", "API-Version header is required")
	}
	if !slices.Contains(ACPSupportedVersions(), version) {
		return acpError(400, "unsupported_api_version", "Unsupported API-Version")
	}
	tail := strings.TrimLeft(strings.TrimPrefix(r.URL.Path, g.Path(s.Prefix)), "/")
	id, action, sep := strings.Cut(tail, "/")
	if strings.Contains(strings.ToLower(r.URL.EscapedPath()), "%2f") || !utf8.ValidString(tail) {
		return acpError(400, "invalid_session_id", "Malformed session id")
	}
	if r.Method == "GET" {
		if id == "" || sep {
			return acpError(400, "invalid_session_id", "A single checkout session id is required")
		}
		action = "get"
	} else if !sep {
		action = "update"
		if id == "" {
			action = "create"
		}
	} else if action != "complete" && action != "cancel" {
		return acpError(404, "unknown_endpoint", "Unknown checkout session endpoint")
	}
	idem := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	var body object
	if action != "get" {
		if idem == "" {
			return acpError(400, "idempotency_key_required", "Idempotency-Key header is required")
		}
		if utf8.RuneCountInString(idem) > 255 {
			return acpError(400, "idempotency_key_invalid", "Idempotency-Key is longer than 255 characters")
		}
		data, e := io.ReadAll(r.Body)
		if e == nil {
			body, e = jsonwire.StrictObject(data)
		}
		if e != nil {
			return acpError(400, "invalid_json", "Expected a JSON body")
		}
	}
	if !slices.Contains(who.Scopes, "payments:pay") && (action == "complete" || !slices.Contains(who.Scopes, "payments:read")) {
		return acpError(403, "insufficient_scope", "This payment scope is required")
	}
	missing := acpError(404, "checkout_session_not_found", "No checkout session '"+id+"'")
	if action == "get" {
		rec, e := s.Load(ctx, id)
		if e != nil {
			return acpInternal()
		}
		if rec == nil || rec.PrincipalID != who.ID {
			return missing
		}
		return acpOK(rec)
	}
	scope, _ := digest([]string{who.ID, action, id})
	key := "acp:v2:idem:" + scope + ":" + encodeComponent(idem)
	requestHash, e := digest(body)
	if e != nil {
		return acpError(400, "invalid_json", "Expected a JSON body")
	}
	replay := func(prior any) acpReply {
		saved := asObject(prior)
		if saved == nil || saved["processing"] == true {
			return acpBusy()
		}
		if saved["requestHash"] != requestHash {
			return acpError(422, "idempotency_conflict", "Idempotency-Key has already been used with a different request body")
		}
		r := acpReply{body: asObject(saved["body"])}
		if decode(saved["status"], &r.status) != nil || decode(saved["headers"], &r.headers) != nil || r.headers == nil {
			return acpInternal()
		}
		r.headers["Idempotent-Replayed"] = "true"
		return r
	}
	prior, e := s.Store.Get(ctx, key)
	if e != nil {
		return acpInternal()
	}
	if prior != nil {
		return replay(prior)
	}
	n, e := s.Store.Incr(ctx, key+":claim", s.IdempotencyTTL)
	if e != nil {
		return acpInternal()
	}
	prior, e = s.Store.Get(ctx, key)
	if e != nil {
		return acpInternal()
	}
	if n != 1 || prior != nil {
		return replay(prior)
	}
	marker := object{"processing": true, "requestHash": requestHash, "at": instant(s.Now).UnixMilli(), "owner": rand.Text()}
	if s.Store.Set(ctx, key, marker, s.IdempotencyTTL) != nil {
		return acpInternal()
	}
	defer func() {
		clean, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if current, e := s.Store.Get(clean, key); e == nil && asObject(current)["owner"] == marker["owner"] {
			if s.Store.Delete(clean, key) == nil {
				_ = s.Store.Delete(clean, key+":claim")
			}
		}
	}()
	var reply acpReply
	row := object{"requestHash": requestHash}
	if action == "create" {
		reply = s.create(ctx, who.ID, body, idem, r.Header.Get("Request-Id"))
	} else {
		rec, e := s.Load(ctx, id)
		if e != nil {
			return acpInternal()
		}
		if rec == nil || rec.PrincipalID != who.ID {
			return missing
		}
		lock := "acp:mutation:" + id
		lease := object{"active": true, "owner": rand.Text()}
		current, e := s.Store.Get(ctx, lock)
		if e != nil {
			return acpInternal()
		}
		claimed := false
		if current == nil {
			claimed, e = s.Store.Add(ctx, lock, lease, s.SessionTTL)
		} else if asObject(current)["active"] == false {
			claimed, e = s.Store.CompareAndSet(ctx, lock, current, lease, s.SessionTTL)
		}
		if e != nil {
			return acpInternal()
		}
		if !claimed {
			return acpError(409, "payment_in_progress", "Another operation on this checkout is in progress")
		}
		defer func() {
			clean, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			_, _ = s.Store.CompareAndSet(clean, lock, lease, object{"active": false, "owner": lease["owner"]}, time.Second)
		}()
		rec, e = s.Load(ctx, id)
		if e != nil {
			return acpInternal()
		}
		if rec == nil || rec.PrincipalID != who.ID {
			return missing
		}
		reply = s.mutate(ctx, g, who, rec, action, body)
		row["revision"] = rec.Revision
	}
	if reply.cache {
		row["status"], row["body"], row["headers"], row["createdAt"] = reply.status, reply.body, reply.headers, instant(s.Now).UnixMilli()
		if s.Store.Set(ctx, key, row, s.IdempotencyTTL) != nil {
			return acpInternal()
		}
	}
	return reply
}

// MountACP registers authenticated checkout routes under the gateway base path.
func MountACP(g *ag.Gateway, options ACPSurface) (*ACPSurface, error) {
	s := &options
	host := s.Merchant
	if s.Store == nil || s.Engine == nil || host == nil || host.Name == "" || host.LineItems == nil || host.Totals == nil || host.Handlers == nil || host.RedeemToken == nil || host.CreateOrder == nil {
		return nil, errors.New("ACP requires a store, engine and merchant callbacks")
	}
	if _, e := NewMoneyFormat(host.Currency, 2, ""); e != nil {
		return nil, e
	}
	if s.RequireAP2 && s.Engine.AP2 == nil {
		return nil, errors.New("configure an AP2 verifier on the payment engine")
	}
	if s.Prefix == "" {
		s.Prefix = "/checkout_sessions"
	}
	if s.SessionTTL == 0 {
		s.SessionTTL = 24 * time.Hour
	}
	if s.IdempotencyTTL == 0 {
		s.IdempotencyTTL = 24 * time.Hour
	}
	if s.SessionTTL < time.Millisecond || s.IdempotencyTTL < time.Millisecond {
		return nil, errors.New("invalid checkout retention")
	}
	handle := func(w http.ResponseWriter, r *http.Request, who ag.Principal) {
		reply := s.dispatch(g, r, who)
		for k, v := range reply.headers {
			w.Header().Set(k, v)
		}
		jsonResponse(w, reply.status, reply.body)
	}
	for _, path := range [][2]string{{"POST", s.Prefix}, {"GET", s.Prefix + "/*"}, {"POST", s.Prefix + "/*"}} {
		if e := g.Route(path[0], path[1], true, handle); e != nil {
			return nil, e
		}
	}
	return s, nil
}

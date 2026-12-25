package payments

import (
	"context"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

const AP2HashAlg = "sha-256"
const AP2CheckoutClosed = "mandate.checkout.1"
const AP2CheckoutOpen = "mandate.checkout.open.1"
const AP2PaymentClosed = "mandate.payment.1"
const AP2PaymentOpen = "mandate.payment.open.1"

// AP2Versions returns a copy of the supported mandate type identifiers.
func AP2Versions() map[string]string {
	return map[string]string{
		"checkoutClosed": AP2CheckoutClosed, "checkoutOpen": AP2CheckoutOpen,
		"paymentClosed": AP2PaymentClosed, "paymentOpen": AP2PaymentOpen,
	}
}

type AP2Error struct{ Code, Message string }

func (e *AP2Error) Error() string { return e.Message }

var wrongTerms = &AP2Error{"mismatched_terms", "inconsistent checkout terms"}
var unresolved = &AP2Error{"unresolved_constraint", "unresolved mandate constraint"}
var badReceipt = &AP2Error{"invalid_receipt", "invalid receipt"}

// MandateVerifier adds credential-provider policy after local verification.
type MandateVerifier interface {
	Name() string
	Supports(mode string) bool
	VerifyPaymentMandate(context.Context, map[string]any, string, map[string]any, Money) (string, error)
}
type AP2Options struct {
	Merchant                                map[string]any
	TrustedCheckoutKeys, TrustedPaymentKeys []map[string]any
	ReceiptKey                              map[string]any
	ReceiptIssuer                           string
	CredentialProvider                      MandateVerifier
	Now                                     func() time.Time
	// Nil allows a 60 second clock skew. A pointer to zero requires exact timestamps.
	ClockSkew *time.Duration
}

type AP2Verifier struct {
	AP2Options
	skew float64
}

func NewAP2Verifier(options AP2Options) (*AP2Verifier, error) {
	if asString(options.Merchant["id"]) == "" {
		return nil, wrongTerms
	}
	if options.TrustedPaymentKeys == nil {
		options.TrustedPaymentKeys = options.TrustedCheckoutKeys
	}
	if options.ReceiptIssuer == "" {
		options.ReceiptIssuer = asString(options.Merchant["id"])
	}
	skew := 60.0
	if options.ClockSkew != nil {
		skew = options.ClockSkew.Seconds()
		if skew < 0 {
			return nil, invalidProof
		}
	}
	return &AP2Verifier{options, skew}, nil
}
func (a *AP2Verifier) MerchantID() string { return asString(a.Merchant["id"]) }
func sameParty(x, y object) bool {
	if id, ok := x["id"]; ok {
		return asString(id) != "" && asString(id) == asString(y["id"])
	}
	return asString(x["name"]) != "" && asString(x["name"]) == asString(y["name"])
}
func ap2Format(currency string) MoneyFormat {
	f := MoneyFormat{Code: strings.ToUpper(currency), Decimals: 2}
	switch f.Code {
	case "JPY", "KRW", "VND", "CLP", "ISK":
		f.Decimals = 0
	case "BHD", "KWD", "JOD", "OMR", "TND":
		f.Decimals = 3
	}
	return f
}
func ap2Int(n any) (int64, bool) {
	if n == nil {
		return 0, false
	}
	var v int64
	if decode(n, &v) != nil || v < 0 || v > MaxMinor {
		return 0, false
	}
	return v, true
}
func ReadCheckoutTotal(value map[string]any) (Money, error) {
	t := asObject(value["totals"])
	code := asString(value["currency"])
	if c := asString(t["currency"]); c != "" {
		n, ok := ap2Int(t["total"])
		if !ok || n == 0 || code != "" && code != c {
			return Money{}, wrongTerms
		}
		return NewMoney(n, ap2Format(c))
	}
	var major float64
	if code == "" || decode(value["total_price"], &major) != nil || major <= 0 {
		return Money{}, wrongTerms
	}
	return ParseMoney(strconv.FormatFloat(major, 'f', -1, 64), ap2Format(code))
}

type AP2CheckoutItem struct {
	ID       string `json:"id"`
	Quantity int    `json:"quantity"`
	Title    string `json:"title,omitempty"`
	Unit     Money  `json:"unit"`
}
type AP2CheckoutInput struct {
	Merchant object            `json:"merchant"`
	OrderID  string            `json:"orderId"`
	Items    []AP2CheckoutItem `json:"items"`
	Currency string            `json:"currency"`
}

// CheckoutPayload returns unsigned claims. The merchant signs them with its own key.
func CheckoutPayload(in AP2CheckoutInput) (map[string]any, error) {
	if len(in.Items) == 0 {
		return nil, wrongTerms
	}
	code := first(in.Currency, in.Items[0].Unit.Format.Code)
	f := ap2Format(code)
	if code != f.Code {
		return nil, wrongTerms
	}
	var n int64
	lines := []object{}
	for _, l := range in.Items {
		_, e := AssertMoney(l.Unit, true, nil)
		if e != nil || l.ID == "" || l.Quantity <= 0 || int64(l.Quantity) > MaxMinor || l.Unit.Format != f || l.Unit.Minor > (MaxMinor-n)/int64(l.Quantity) {
			return nil, wrongTerms
		}
		n += l.Unit.Minor * int64(l.Quantity)
		lines = append(lines, object{"id": l.ID, "quantity": l.Quantity, "product": object{"id": l.ID, "title": first(l.Title, l.ID)}})
	}
	if n <= 0 {
		return nil, wrongTerms
	}
	now := time.Now().Unix()
	v := object{"merchant": in.Merchant, "currency": code, "iat": now, "exp": now + 600, "line_items": lines, "totals": object{"total": n, "currency": code}}
	if in.OrderID != "" {
		v["order_id"] = in.OrderID
	}
	return v, nil
}
func ap2Basket(raw any) (string, error) {
	var items []object
	if decode(raw, &items) != nil || len(items) == 0 {
		return "", wrongTerms
	}
	keys := make([]string, 0, len(items))
	for _, l := range items {
		id := asString(l["id"])
		n, ok := ap2Int(l["quantity"])
		if id == "" || !ok || n == 0 {
			return "", wrongTerms
		}
		hash, e := digest([]any{id, n})
		if e != nil {
			return "", e
		}
		keys = append(keys, hash)
	}
	sort.Strings(keys)
	return digest(keys)
}
func ap2Date(v any) (time.Time, error) {
	s := asString(v)
	if len(s) == 10 {
		return time.Parse("2006-01-02", s)
	}
	return time.Parse(time.RFC3339Nano, s)
}
func (a *AP2Verifier) constraints(kind string, limits []any, claims object, hash string) error {
	for _, raw := range limits {
		c := asObject(raw)
		switch c["type"] {
		case "payment.amount_range":
			var amount int64
			var code string
			if kind == "checkout" {
				total, e := ReadCheckoutTotal(claims)
				if e != nil {
					return unresolved
				}
				amount, code = total.Minor, total.Format.Code
			} else {
				payment := asObject(claims["payment_amount"])
				amount, _ = ap2Int(payment["amount"])
				code = asString(payment["currency"])
			}
			if c["currency"] != code || c["min"] == nil && c["max"] == nil {
				return unresolved
			}
			if v, has := c["min"]; has {
				if n, ok := ap2Int(v); !ok || n > amount {
					return unresolved
				}
			}
			if v, has := c["max"]; has {
				if n, ok := ap2Int(v); !ok || n < amount {
					return unresolved
				}
			}
		case "payment.allowed_payees", "checkout.allowed_merchants":
			key := "payee"
			if c["type"] == "checkout.allowed_merchants" {
				key = "merchant"
			}
			list, _ := c["allowed"].([]any)
			ok := false
			for _, candidate := range list {
				if sameParty(asObject(candidate), asObject(claims[key])) {
					ok = true
					break
				}
			}
			if !ok {
				return unresolved
			}
		case "payment.reference":
			if c["conditional_transaction_id"] != hash {
				return unresolved
			}
		case "payment.execution_date":
			if c["not_before"] == nil && c["not_after"] == nil {
				return unresolved
			}
			when := instant(a.Now)
			if v, has := claims["execution_date"]; has {
				d, e := ap2Date(v)
				if e != nil {
					return unresolved
				}
				when = d
			}
			if v, has := c["not_before"]; has {
				d, e := ap2Date(v)
				if e != nil || when.Before(d) {
					return unresolved
				}
			}
			if v, has := c["not_after"]; has {
				d, e := ap2Date(v)
				if e != nil || when.After(d) {
					return unresolved
				}
			}
		case "checkout.line_items":
			items, _ := claims["line_items"].([]any)
			needs, _ := c["items"].([]any)
			if len(needs) == 0 {
				return unresolved
			}
			pool := map[string]int64{}
			qty := func(l object) int64 {
				if n, has := l["quantity"]; has {
					v, _ := ap2Int(n)
					return v
				}
				return 1
			}
			for _, v := range items {
				l := asObject(v)
				id := asString(l["id"])
				n := qty(l)
				if id == "" || n <= 0 || pool[id] > MaxMinor-n {
					return unresolved
				}
				pool[id] += n
			}
			for _, v := range needs {
				l := asObject(v)
				n := qty(l)
				if n <= 0 {
					return unresolved
				}
				candidates, _ := l["acceptable_items"].([]any)
				for _, item := range candidates {
					key := asString(asObject(item)["id"])
					if key == "" {
						return unresolved
					}
					take := min(n, pool[key])
					pool[key] -= take
					n -= take
					if n == 0 {
						break
					}
				}
				if n > 0 {
					return unresolved
				}
			}
		default:
			return unresolved
		}
	}
	return nil
}

type ap2Evidence struct {
	claims     object
	limits     []any
	mode, hash string
}

func (a *AP2Verifier) evidence(kind, text string, options object) (*ap2Evidence, error) {
	keys := a.TrustedCheckoutKeys
	vct, openVCT := AP2CheckoutClosed, AP2CheckoutOpen
	aud := a.MerchantID()
	if kind == "payment" {
		keys = a.TrustedPaymentKeys
		vct, openVCT = AP2PaymentClosed, AP2PaymentOpen
		aud = "credential-provider"
	}
	mode := "direct"
	var chain []object
	var limits []any
	var opens []string
	if raw, has := options["openMandates"]; has && decode(raw, &opens) != nil {
		return nil, invalidProof
	}
	for _, open := range opens {
		mode = "delegated"
		v, e := a.presentation(open, keys)
		if e != nil {
			return nil, e
		}
		if v.claims["vct"] != openVCT || v.missing {
			return nil, unresolved
		}
		holder := asObject(asObject(v.claims["cnf"])["jwk"])
		if ap2Alg(holder, "verify") == "" {
			return nil, invalidProof
		}
		chain = append(chain, holder)
		if raw, has := v.claims["constraints"]; has {
			c, ok := raw.([]any)
			if !ok {
				return nil, unresolved
			}
			limits = append(limits, c...)
		}
	}
	trusted := append(append([]object{}, keys...), chain...)
	data, e := a.presentation(text, trusted)
	if e != nil {
		return nil, e
	}
	if data.claims["vct"] != vct {
		return nil, &AP2Error{"invalid_mandate", "wrong mandate type"}
	}
	nonce, requested := options["nonce"]
	if data.binding == "" {
		_, cnf := data.claims["cnf"]
		_, audience := data.claims["aud"]
		if len(chain) > 0 || cnf || requested || audience {
			return nil, invalidProof
		}
	} else {
		holder := asObject(asObject(data.claims["cnf"])["jwk"])
		if len(chain) > 0 {
			holder = chain[len(chain)-1]
		}
		claims, e := a.checkedJWS(data.binding, []object{holder}, true, true)
		if e != nil {
			return nil, e
		}
		if claims["sd_hash"] != data.hash || claims["aud"] != aud || claims["iat"] == nil || asString(claims["nonce"]) == "" || requested && claims["nonce"] != asString(nonce) {
			return nil, invalidProof
		}
	}
	return &ap2Evidence{data.claims, limits, mode, data.hash}, nil
}
func (a *AP2Verifier) VerifyCheckoutMandate(presentation string, options map[string]any) (map[string]any, error) {
	ev, e := a.evidence("checkout", presentation, options)
	if e != nil {
		return nil, e
	}
	jwt := asString(options["checkoutJwt"])
	hash := ap2Hash(jwt)
	if jwt == "" || ev.claims["checkout_jwt"] != jwt || ev.claims["checkout_hash"] != hash {
		return nil, wrongTerms
	}
	doc, e := a.checkedJWS(jwt, a.TrustedCheckoutKeys, true, false)
	if e != nil {
		return nil, e
	}
	view := asObject(options["expected"])
	if !sameParty(asObject(doc["merchant"]), a.Merchant) || view["merchantId"] != a.MerchantID() {
		return nil, wrongTerms
	}
	total, e := ReadCheckoutTotal(doc)
	if e != nil {
		return nil, e
	}
	want, e := AssertMoney(view["total"], false, nil)
	if e != nil || total != want {
		return nil, wrongTerms
	}
	if r, has := view["revision"]; has && (doc["revision"] == nil || r != fmt.Sprint(doc["revision"])) {
		return nil, wrongTerms
	}
	if v, has := view["lineItems"]; has {
		left, e := ap2Basket(v)
		if e != nil {
			return nil, e
		}
		right, e := ap2Basket(doc["line_items"])
		if e != nil || left != right {
			return nil, wrongTerms
		}
	}
	if e = a.constraints("checkout", ev.limits, doc, hash); e != nil {
		return nil, e
	}
	receipt := object{"status": "Success", "reference": ev.hash}
	if id, ok := doc["order_id"].(string); ok {
		receipt["order_id"] = id
	}
	jwtReceipt, e := a.IssueReceipt("checkout", receipt)
	if e != nil {
		return nil, e
	}
	return object{"checkoutJwt": jwt, "checkoutHash": hash, "checkout": doc, "mode": ev.mode, "receipt": jwtReceipt}, nil
}
func (a *AP2Verifier) VerifyPaymentMandate(ctx context.Context, presentation string, options map[string]any) (map[string]any, error) {
	hash := asString(options["checkoutHash"])
	payee := asObject(options["payee"])
	total, e := AssertMoney(options["amount"], false, nil)
	if e != nil || ap2Format(total.Format.Code) != total.Format || !sameParty(payee, a.Merchant) || hash == "" {
		return nil, wrongTerms
	}
	ev, e := a.evidence("payment", presentation, options)
	if e != nil {
		return nil, e
	}
	if ev.claims["transaction_id"] != hash || !sameParty(asObject(ev.claims["payee"]), payee) {
		return nil, wrongTerms
	}
	stated := asObject(ev.claims["payment_amount"])
	n, ok := ap2Int(stated["amount"])
	if !ok || total.Minor != n || stated["currency"] != total.Format.Code {
		return nil, wrongTerms
	}
	if e = a.constraints("payment", ev.limits, ev.claims, hash); e != nil {
		return nil, e
	}
	authority, ref := "local-crypto", ev.hash
	if provider := a.CredentialProvider; provider != nil {
		if !provider.Supports(ev.mode) {
			return nil, &AP2Error{"unsupported_mode", "unsupported payment mode"}
		}
		ref, e = provider.VerifyPaymentMandate(ctx, ev.claims, hash, payee, total)
		if e != nil || ref == "" {
			return nil, &AP2Error{"invalid_mandate", "the provider declined this mandate"}
		}
		authority = provider.Name()
	}
	receipt, e := a.IssueReceipt("payment", object{"status": "Success", "reference": ev.hash, "payment_id": ref})
	if e != nil {
		return nil, e
	}
	return object{"checkoutHash": hash, "payee": payee, "amount": total, "mode": ev.mode, "verifiedBy": authority, "reference": ref, "receipt": receipt}, nil
}
func (a *AP2Verifier) VerifyPair(ctx context.Context, mandates object, total Money, items []Item) (map[string]any, error) {
	co := object{"checkoutJwt": mandates["checkoutJwt"], "expected": object{"merchantId": a.MerchantID(), "total": total, "lineItems": items}}
	if v := mandates["openCheckout"]; v != nil {
		co["openMandates"] = v
	}
	checkout, e := a.VerifyCheckoutMandate(asString(mandates["checkout"]), co)
	if e != nil {
		return nil, e
	}
	po := object{"checkoutHash": checkout["checkoutHash"], "payee": a.Merchant, "amount": total}
	if v := mandates["openPayment"]; v != nil {
		po["openMandates"] = v
	}
	payment, e := a.VerifyPaymentMandate(ctx, asString(mandates["payment"]), po)
	if e != nil {
		return nil, e
	}
	return object{"checkoutReceipt": checkout["receipt"], "paymentReceipt": payment["receipt"], "checkoutHash": checkout["checkoutHash"]}, nil
}

func validReceipt(kind string, c object) bool {
	if c["status"] != "Success" && c["status"] != "Error" || asString(c["reference"]) == "" {
		return false
	}
	if kind == "payment" {
		return asString(c["payment_id"]) != ""
	}
	_, has := c["payment_id"]
	return kind == "checkout" && !has
}
func (a *AP2Verifier) IssueReceipt(kind string, fields map[string]any) (string, error) {
	if !validReceipt(kind, fields) {
		return "", badReceipt
	}
	payload := object{"iss": a.ReceiptIssuer, "iat": instant(a.Now).Unix()}
	for _, k := range []string{"status", "reference", "error", "error_description", "order_id", "payment_id", "psp_confirmation_id"} {
		if v, ok := fields[k]; ok {
			payload[k] = v
		}
	}
	return ap2Sign(payload, a.ReceiptKey)
}
func (a *AP2Verifier) VerifyReceipt(receipt string, keys []map[string]any, kind, mandateHash string) (map[string]any, error) {
	doc, e := a.checkedJWS(receipt, keys, false, false)
	if e != nil || doc["iat"] == nil || doc["iss"] != a.ReceiptIssuer || !validReceipt(kind, doc) || mandateHash != "" && doc["reference"] != mandateHash {
		return nil, badReceipt
	}
	return doc, nil
}

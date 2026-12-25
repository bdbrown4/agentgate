package payments

import (
	"context"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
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

// AP2Options configures AgentGate's experimental flat mandate profile.
// TrustedMerchantKeys verify the merchant's checkout JWT. The distinct
// TrustedCheckoutKeys authorize the wallet that signs checkout mandates.
type AP2Options struct {
	TrustedMerchantKeys                     []map[string]any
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
	return asString(x["name"]) != "" && asString(x["name"]) == asString(y["name"]) &&
		asString(x["website"]) != "" && asString(x["website"]) == asString(y["website"])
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
		f, err := commerceFormat(c)
		if err != nil {
			return Money{}, err
		}
		return NewMoney(n, f)
	}
	var major float64
	if code == "" || decode(value["total_price"], &major) != nil || major <= 0 {
		return Money{}, wrongTerms
	}
	f, err := commerceFormat(code)
	if err != nil {
		return Money{}, err
	}
	return ParseMoney(strconv.FormatFloat(major, 'f', -1, 64), f)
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
	f, err := commerceFormat(code)
	if err != nil || code != f.Code {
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
	v := object{"jti": uuid.NewString(), "merchant": in.Merchant, "currency": code, "iat": now, "exp": now + 600, "line_items": lines, "totals": object{"total": n, "currency": code}}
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

var ap2DateSyntax = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,3})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9]))?$`)

func ap2Date(v any) (time.Time, error) {
	s := asString(v)
	if !ap2DateSyntax.MatchString(s) || strings.HasPrefix(s, "0000") {
		return time.Time{}, unresolved
	}
	if len(s) == 10 {
		return time.Parse("2006-01-02", s)
	}
	return time.Parse(time.RFC3339Nano, s)
}
func (a *AP2Verifier) constraints(kind string, limits []any, claims object, openCheckouts []string) error {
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
			if kind != "payment" || asString(c["conditional_transaction_id"]) == "" || !slices.Contains(openCheckouts, asString(c["conditional_transaction_id"])) {
				return unresolved
			}
		case "payment.execution_date":
			if c["not_before"] == nil && c["not_after"] == nil {
				return unresolved
			}
			now := instant(a.Now)
			when := now
			if v, has := claims["execution_date"]; has {
				d, e := ap2Date(v)
				if e != nil {
					return unresolved
				}
				when = d
			}
			if v, has := c["not_before"]; has {
				d, e := ap2Date(v)
				if e != nil || when.Before(d) || now.Before(d) {
					return unresolved
				}
			}
			if v, has := c["not_after"]; has {
				d, e := ap2Date(v)
				if e != nil || when.After(d) || now.After(d) {
					return unresolved
				}
			}
		case "checkout.line_items":
			if kind != "checkout" || !matchesBasket(claims["line_items"], c["items"]) {
				return unresolved
			}
		default:
			return unresolved
		}
	}
	return nil
}

type ap2Evidence struct {
	claims                  object
	limits                  []any
	mode, hash              string
	openHashes, claimHashes []string
}

func linkedMandate(claims object, audience, parent string) bool {
	if aud, has := claims["aud"]; has && aud != audience {
		return false
	}
	binding, has := claims["sd_hash"]
	if parent == "" {
		return !has
	}
	return has && binding == parent
}

// evidence verifies AgentGate's flat, separately presented SD-JWT profile.
// Every delegation is signed by the previous grant's holder, binds the
// exact previous presentation, and narrows the final authority.
func (a *AP2Verifier) evidence(kind, text string, options object) (*ap2Evidence, error) {
	keys := a.TrustedCheckoutKeys
	vct, openVCT := AP2CheckoutClosed, AP2CheckoutOpen
	aud := a.MerchantID()
	if kind == "payment" {
		keys = a.TrustedPaymentKeys
		vct, openVCT = AP2PaymentClosed, AP2PaymentOpen
		aud = "credential-provider"
	}
	var opens []string
	if raw, has := options["openMandates"]; has && (decode(raw, &opens) != nil || opens == nil) {
		return nil, invalidProof
	}
	ev := &ap2Evidence{mode: "direct", openHashes: []string{}, claimHashes: []string{}}
	var fixed []object
	var holder object
	var parent string
	for _, open := range opens {
		v, err := a.presentation(open, keys)
		if err != nil {
			return nil, err
		}
		if v.claims["vct"] != openVCT || v.unsafeMissing || v.binding != "" || !linkedMandate(v.claims, aud, parent) {
			return nil, unresolved
		}
		holder = asObject(asObject(v.claims["cnf"])["jwk"])
		if ap2Alg(holder, "verify") == "" {
			return nil, invalidProof
		}
		keys = []object{holder}
		parent = v.hash
		ev.mode = "delegated"
		ev.openHashes = append(ev.openHashes, v.hash)
		ev.claimHashes = append(ev.claimHashes, v.issuerDigest)
		if raw, has := v.claims["constraints"]; has {
			c, ok := raw.([]any)
			if !ok {
				return nil, unresolved
			}
			ev.limits = append(ev.limits, c...)
		}
		if kind == "payment" {
			fixed = append(fixed, v.claims)
		}
	}
	data, err := a.presentation(text, keys)
	if err != nil {
		return nil, err
	}
	if data.claims["vct"] != vct {
		return nil, &AP2Error{"invalid_mandate", "wrong mandate type"}
	}
	if !linkedMandate(data.claims, aud, parent) {
		return nil, invalidProof
	}
	for _, open := range fixed {
		for _, name := range []string{"payment_amount", "payee", "payment_instrument", "pisp", "execution_date"} {
			if value, has := open[name]; has {
				actual, present := data.claims[name]
				if !present || !reflect.DeepEqual(value, actual) {
					return nil, unresolved
				}
			}
		}
	}
	nonce, requested := options["nonce"]
	if requested && asString(nonce) == "" {
		return nil, invalidProof
	}
	_, cnf := data.claims["cnf"]
	_, audience := data.claims["aud"]
	if data.binding == "" {
		if holder != nil || cnf || requested || audience || data.missing {
			return nil, invalidProof
		}
	} else {
		if holder == nil {
			holder = asObject(asObject(data.claims["cnf"])["jwk"])
		}
		claims, err := a.checkedJWS(data.binding, []object{holder}, true, true)
		if err != nil {
			return nil, err
		}
		if claims["sd_hash"] != data.hash || claims["aud"] != aud || claims["iat"] == nil || asString(claims["nonce"]) == "" || requested && claims["nonce"] != asString(nonce) {
			return nil, invalidProof
		}
	}
	ev.claims, ev.hash = data.claims, data.hash
	return ev, nil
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
	doc, e := a.checkedJWS(jwt, a.TrustedMerchantKeys, true, false)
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
	if r, has := view["revision"]; has {
		revision := asString(doc["revision"])
		if number, ok := ap2Int(doc["revision"]); ok {
			revision = strconv.FormatInt(number, 10)
		}
		if revision == "" || r != revision {
			return nil, wrongTerms
		}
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
	if e = a.constraints("checkout", ev.limits, doc, nil); e != nil {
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
	return object{"checkoutJwt": jwt, "checkoutHash": hash, "checkout": doc, "mode": ev.mode, "receipt": jwtReceipt, "openCheckoutHashes": ev.openHashes, "openClaimHashes": ev.claimHashes}, nil
}
func (a *AP2Verifier) VerifyPaymentMandate(ctx context.Context, presentation string, options map[string]any) (map[string]any, error) {
	hash := asString(options["checkoutHash"])
	payee := asObject(options["payee"])
	total, e := AssertMoney(options["amount"], false, nil)
	f, formatErr := commerceFormat(total.Format.Code)
	if e != nil || formatErr != nil || f != total.Format || !sameParty(payee, a.Merchant) || hash == "" {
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
	if raw, has := ev.claims["execution_date"]; has {
		when, err := ap2Date(raw)
		if err != nil || when.After(instant(a.Now)) {
			return nil, unresolved
		}
	}
	var checkoutHashes []string
	if raw, has := options["openCheckoutHashes"]; has && (decode(raw, &checkoutHashes) != nil || checkoutHashes == nil) {
		return nil, invalidProof
	}
	if e = a.constraints("payment", ev.limits, ev.claims, checkoutHashes); e != nil {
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
	return object{"checkoutHash": hash, "payee": payee, "amount": total, "mode": ev.mode, "verifiedBy": authority, "reference": ref, "receipt": receipt, "openClaimHashes": ev.claimHashes}, nil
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
	po := object{"checkoutHash": checkout["checkoutHash"], "payee": a.Merchant, "amount": total, "openCheckoutHashes": checkout["openCheckoutHashes"]}
	if v := mandates["openPayment"]; v != nil {
		po["openMandates"] = v
	}
	payment, e := a.VerifyPaymentMandate(ctx, asString(mandates["payment"]), po)
	if e != nil {
		return nil, e
	}
	claims := append(checkout["openClaimHashes"].([]string), payment["openClaimHashes"].([]string)...)
	return object{"checkoutReceipt": checkout["receipt"], "paymentReceipt": payment["receipt"], "checkoutHash": checkout["checkoutHash"], "openClaimHashes": claims}, nil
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

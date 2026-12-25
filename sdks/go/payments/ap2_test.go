package payments

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"maps"
	"testing"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
	jose "github.com/go-jose/go-jose/v4"
)

func ap2TestKey(t *testing.T) (public, private object) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	if decode(jose.JSONWebKey{Key: pub}, &public) != nil || decode(jose.JSONWebKey{Key: priv}, &private) != nil {
		t.Fatal("encode fixture key")
	}
	return
}

func signedForTest(t *testing.T, key, claims object) string {
	t.Helper()
	text, err := ap2Sign(claims, key)
	if err != nil {
		t.Fatal(err)
	}
	return text
}

func TestMandateSignersAndRevision(t *testing.T) {
	merchant, shopKey := ap2TestKey(t)
	wallet, walletKey := ap2TestKey(t)
	_, stranger := ap2TestKey(t)
	shop := object{"id": "shop", "name": "Store", "website": "https://shop.example"}
	verifier, err := NewAP2Verifier(AP2Options{Merchant: shop, TrustedMerchantKeys: []object{merchant}, TrustedCheckoutKeys: []object{wallet}, ReceiptKey: shopKey})
	if err != nil {
		t.Fatal(err)
	}
	items := []AP2CheckoutItem{{ID: "tea", Quantity: 2, Unit: testHold("", 125).Amount}}
	input := AP2CheckoutInput{Merchant: shop, Items: items}
	terms, err := CheckoutPayload(input)
	if err != nil {
		t.Fatal(err)
	}
	second, err := CheckoutPayload(input)
	if err != nil || terms["jti"] == second["jti"] || terms["jti"] == nil {
		t.Fatalf("missing unique checkout identity: %v", err)
	}
	terms["revision"] = 1_000_000
	verify := func(checkoutSigner, mandateSigner object, revision string, changes object) error {
		ticket := signedForTest(t, checkoutSigner, terms)
		closed := object{"vct": AP2CheckoutClosed, "checkout_hash": ap2Hash(ticket), "checkout_jwt": ticket, "exp": terms["exp"]}
		maps.Copy(closed, changes)
		options := object{"checkoutJwt": ticket, "expected": object{"merchantId": "shop", "revision": revision, "total": testHold("", 250).Amount, "lineItems": items}}
		_, err := verifier.VerifyCheckoutMandate(signedForTest(t, mandateSigner, closed)+"~", options)
		return err
	}
	if err := verify(shopKey, walletKey, "1000000", nil); err != nil {
		t.Fatal(err)
	}
	for _, err := range []error{
		verify(walletKey, walletKey, "1000000", nil),
		verify(shopKey, stranger, "1000000", nil),
		verify(shopKey, walletKey, "1000001", nil),
		verify(shopKey, walletKey, "1000000", object{"aud": "different"}),
		verify(shopKey, walletKey, "1000000", object{"sd_hash": "untrusted parent"}),
	} {
		if err == nil {
			t.Fatal("wrong signing authority, revision or parent accepted")
		}
	}
	verifier.TrustedMerchantKeys = nil
	if err := verify(shopKey, walletKey, "1000000", nil); err == nil {
		t.Fatal("used wallet as implicit merchant")
	}
}

func TestMandateDisclosureRules(t *testing.T) {
	public, private := ap2TestKey(t)
	now := time.Unix(1_800_000_000, 0)
	verifier, err := NewAP2Verifier(AP2Options{Merchant: object{"id": "shop"}, TrustedPaymentKeys: []object{public}, ReceiptKey: private, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	opts := object{"checkoutHash": "order", "payee": object{"id": "shop"}, "amount": testHold("", 250).Amount}
	base := object{"exp": now.Unix() + 7200, "vct": AP2PaymentClosed, "transaction_id": "order", "payee": opts["payee"], "payment_amount": object{"amount": 250, "currency": "USD"}}
	verify := func(text string) error {
		_, err := verifier.VerifyPaymentMandate(t.Context(), text, opts)
		return err
	}
	if err := verify(signedForTest(t, private, base) + "~"); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"nbf", "iat", "cnf", "aud", "execution_date"} {
		v := object{"nbf": now.Unix() + 3600, "iat": now.Unix() + 3600, "cnf": object{"jwk": public}, "aud": "another", "execution_date": "2099-01-01"}[field]
		raw, _ := json.Marshal([]any{"random fixture", field, v})
		disclosure := base64.RawURLEncoding.EncodeToString(raw)
		claims := maps.Clone(base)
		claims["_sd"] = []string{ap2Hash(disclosure)}
		token := signedForTest(t, private, claims) + "~"
		if err := verify(token); err == nil {
			t.Fatalf("accepted an omitted %s without binding", field)
		}
		if err := verify(token + disclosure + "~"); err == nil {
			t.Fatalf("failed to check expanded %s", field)
		}
	}
}

func TestMandateBasketCoverage(t *testing.T) {
	tea, bread := object{"id": "tea"}, object{"id": "bread"}
	lines := []any{object{"id": "tea", "quantity": 2}, bread}
	onlyTea := object{"quantity": 2, "acceptable_items": []any{tea}}
	either := object{"quantity": 1, "acceptable_items": []any{tea, bread}}
	for _, need := range [][]any{{either, onlyTea}, {onlyTea, either}} {
		if !matchesBasket(lines, need) {
			t.Fatalf("failed to assign alternatives: %v", need)
		}
	}
	if matchesBasket(lines, []any{onlyTea}) || matchesBasket(lines, []any{onlyTea, onlyTea}) {
		t.Fatal("approved mismatched basket")
	}
	if !matchesBasket([]any{object{"id": "tea", "quantity": MaxMinor}}, []any{object{"quantity": MaxMinor, "acceptable_items": []any{tea}}}) {
		t.Fatal("large quantity mismatch")
	}
}

func TestMandateTimeAndCurrency(t *testing.T) {
	for code, digits := range map[string]int{"JPY": 0, "BIF": 0, "UYI": 0, "EUR": 2, "KWD": 3, "IQD": 3, "CLF": 4, "UYW": 4} {
		m, err := ReadCheckoutTotal(object{"totals": object{"currency": code, "total": 725.0}})
		if err != nil || m.Minor != 725 || m.Format.Decimals != digits {
			t.Fatalf("%s got %v, %v", code, m, err)
		}
	}
	if _, err := ReadCheckoutTotal(object{"currency": "ZZZ", "total_price": 1}); err == nil {
		t.Fatal("unknown precision accepted")
	}
	for _, invalid := range []string{"0000-01-01", "2001-02-29", "2000-01-01T00:00:00", "2000-01-01T00:00:00+24:00", "2000-01-01T00:00:00.9999Z"} {
		if _, err := ap2Date(invalid); err == nil {
			t.Errorf("accepted %s", invalid)
		}
	}
	v := AP2Verifier{AP2Options: AP2Options{Now: func() time.Time { return time.Unix(1_800_000_000, 0) }}}
	if err := v.constraints("payment", []any{object{"type": "payment.execution_date", "not_after": "2001-01-01"}}, object{"execution_date": "2000-01-01"}, nil); err == nil {
		t.Fatal("accepted a backdated capture")
	}
}

type testConsent struct{}

func (testConsent) MerchantID() string { return "shop" }
func (testConsent) VerifyPair(_ context.Context, v object, _ Money, _ []Item) (object, error) {
	return object{"checkoutHash": v["checkout"], "openClaimHashes": []string{"issuer-grant"}}, nil
}

func TestConsentClaimRetentionAndRelease(t *testing.T) {
	ctx := t.Context()
	m := state.NewMemoryStore()
	defer m.Dispose()
	processor := testProcessor(t, "fail-before", "commit-then-drop")
	engine := NewPaymentsEngine(m, processor)
	engine.AP2 = testConsent{}
	pay := func(key, want string) {
		t.Helper()
		input := testPayment(key)
		input.Mandates = object{"checkout": key}
		out, err := engine.Pay(ctx, input)
		if err != nil || out["result"] != want {
			t.Fatalf("%s: %v %v", key, out, err)
		}
	}
	pay("a", "failed")
	pay("b", "needs-reconcile")
	pay("c", "declined")
	input := testPayment("b")
	id, _, _, _ := engine.resolve(ctx, input)
	if _, err := engine.Reconcile(ctx, id); err != nil {
		t.Fatal(err)
	}
	if out, err := engine.Pay(ctx, input); err != nil || out["result"] != "already-paid" {
		t.Fatalf("expired authority blocked replay: %v %v", out, err)
	}
	pay("d", "declined")
	if processor.Captures() != 1 || len(processor.Dispatches()) != 2 {
		t.Fatal("consent replay")
	}
	proof := object{"checkoutHash": "new"}
	first := object{"id": "x", "attempt": 1}
	second := object{"id": "x", "attempt": 2}
	if ok, err := engine.claimConsents(ctx, first, proof); err != nil || !ok {
		t.Fatal(err)
	}
	if err := engine.releaseConsents(ctx, first, proof); err != nil {
		t.Fatal(err)
	}
	if ok, err := engine.claimConsents(ctx, second, proof); err != nil || !ok {
		t.Fatal(err)
	}
	if err := engine.releaseConsents(ctx, first, proof); err != nil {
		t.Fatal(err)
	}
	if ok, err := engine.claimConsents(ctx, first, proof); err != nil || ok {
		t.Fatal("stale release erased newer grant")
	}
}

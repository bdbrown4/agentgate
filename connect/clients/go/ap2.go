package main

import (
	"context"
	"errors"
	p "github.com/bdbrown4/agentgate/sdks/go/payments"
	"slices"
	"time"
)

type verifierExample struct {
	mode  string
	modes []string
	id    string
}

func (v verifierExample) Name() string { return "fixture" }
func (v verifierExample) Supports(mode string) bool {
	return v.modes == nil || slices.Contains(v.modes, mode)
}
func (v verifierExample) VerifyPaymentMandate(ctx context.Context, claims obj, hash string, payee obj, total p.Money) (string, error) {
	if v.mode == "yes" && claims["transaction_id"] == hash && payee["id"] == v.id {
		return "approved", nil
	}
	return "", errors.New("refused")
}
func (c *consumer) ap2(ctx context.Context, r obj) (any, error) {
	clock := int64(integer(r["clock"]))
	zero := time.Duration(0)
	opt := p.AP2Options{Merchant: r["merchant"].(obj), ClockSkew: &zero, Now: func() time.Time { return time.UnixMilli(clock) }}
	if e := parseAs(r["merchantKeys"], &opt.TrustedMerchantKeys); e != nil {
		return nil, e
	}
	if e := parseAs(r["checkoutKeys"], &opt.TrustedCheckoutKeys); e != nil {
		return nil, e
	}
	if e := parseAs(r["paymentKeys"], &opt.TrustedPaymentKeys); e != nil {
		return nil, e
	}
	opt.ReceiptKey, _ = r["receiptKey"].(obj)
	if provider := str(r["provider"]); provider != "" {
		var modes []string
		if r["providerModes"] != nil {
			modes = stringsOf(r["providerModes"])
		}
		opt.CredentialProvider = verifierExample{provider, modes, str(opt.Merchant["id"])}
	}
	a, e := p.NewAP2Verifier(opt)
	if e != nil {
		return nil, e
	}
	options, _ := r["options"].(obj)
	input, _ := r["value"].(obj)
	text := str(r["value"])
	run := func() (any, error) {
		switch r["action"] {
		case "read":
			return p.ReadCheckoutTotal(input)
		case "payload":
			var payload p.AP2CheckoutInput
			if e := parseAs(input, &payload); e != nil {
				return nil, e
			}
			return p.CheckoutPayload(payload)
		case "checkout":
			return a.VerifyCheckoutMandate(text, options)
		case "payment":
			return a.VerifyPaymentMandate(ctx, text, options)
		case "issue":
			return a.IssueReceipt(str(r["kind"]), input)
		case "receipt":
			var keys []obj
			if e := parseAs(options["keys"], &keys); e != nil {
				return nil, e
			}
			return a.VerifyReceipt(text, keys, str(options["kind"]), str(options["mandateHash"]))
		case "engine":
			sim := p.NewSandboxMethod()
			engine := p.NewPaymentsEngine(c.store, sim)
			engine.AP2 = a
			var cmd p.PayInput
			if e := parseAs(input, &cmd); e != nil {
				return nil, e
			}
			cmd.Principal = *payUser("owner")
			out, e := engine.Pay(ctx, cmd)
			if e != nil {
				return nil, e
			}
			return obj{"result": out["result"], "captures": sim.Captures()}, nil
		}
		return nil, errors.New("unknown action")
	}
	v, e := run()
	if e != nil {
		return obj{"refused": true}, nil
	}
	return v, nil
}

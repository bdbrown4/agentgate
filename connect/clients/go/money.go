package main

import (
	"context"
	"encoding/json"
	"errors"

	p "github.com/bdbrown4/agentgate/sdks/go/payments"
	"github.com/bdbrown4/agentgate/sdks/go/state"
)

func parseAs(v, out any) error {
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	return json.Unmarshal(b, out)
}
func amountTest(v obj) (any, error) {
	if raw, ok := v["terms"]; ok {
		var t p.Terms
		if e := parseAs(raw, &t); e != nil {
			return nil, e
		}
		return p.TermsFingerprint(t)
	}
	if raw, ok := v["scopes"]; ok {
		return p.ActionsFromScopes(stringsOf(raw)), nil
	}
	var m p.Money
	var err error
	if raw, ok := v["format"]; ok {
		var f p.MoneyFormat
		if e := parseAs(raw, &f); e != nil {
			return nil, e
		}
		m, err = p.ParseMoney(v["text"].(string), f)
	} else {
		var cap *int64
		if n, ok := v["cap"].(float64); ok {
			i := int64(n)
			cap = &i
		}
		m, err = p.AssertMoney(v["amount"], v["zero"] == true, cap)
	}
	if err != nil {
		return nil, err
	}
	if x, ok := v["add"]; ok {
		a, e := p.AssertMoney(x, true, nil)
		if e != nil {
			return nil, e
		}
		m, e = p.AddMoney(m, a)
		if e != nil {
			return nil, e
		}
	}
	return obj{"value": m, "display": p.FormatMoney(m), "terms": p.MoneyToJSON(m)}, nil
}
func (c *consumer) money(ctx context.Context, r obj) (any, error) {
	if items, ok := r["values"].([]any); ok {
		out := make([]any, len(items))
		for i, entry := range items {
			v, e := amountTest(entry.(obj))
			if e != nil {
				v = obj{"invalid": true}
			}
			out[i] = v
		}
		return out, nil
	}
	b := p.SpendBudget{Store: c.store, AllowUnconfiguredCurrencies: r["allowOther"] == true}
	if r["action"] == "validateLimits" {
		if e := parseAs(r["limits"], &b.Limits); e != nil || b.Limits == nil {
			return "invalid", nil
		}
		// Exercise the budget's own per-currency checks without touching any
		// reservations or indexes on the caller's store.
		store := state.NewMemoryStore()
		defer store.Dispose()
		b.Store = store
		for _, limit := range b.Limits {
			if _, e := b.Remaining(ctx, limit.Currency); e != nil {
				return "invalid", nil
			}
		}
		return "valid", nil
	}
	if e := parseAs(r["limits"], &b.Limits); e != nil {
		return nil, e
	}
	var out any
	var err error
	switch r["action"] {
	case "total":
		code := r["currency"].(string)
		total, e := b.WindowTotal(ctx, code)
		if e != nil {
			return nil, e
		}
		left, e := b.Remaining(ctx, code)
		res := obj{"total": total}
		if left != nil {
			res["remaining"] = left
		}
		return res, e
	case "reserve":
		var h p.Hold
		if e := parseAs(r["hold"], &h); e != nil {
			return nil, e
		}
		out, err = b.Reserve(ctx, h)
	case "release":
		out, err = b.Release(ctx, r["id"].(string))
	case "settle":
		out, err = b.Settle(ctx, r["id"].(string))
	}
	var limit *p.BudgetExceededError
	if errors.As(err, &limit) {
		return "limited", nil
	}
	if errors.Is(err, p.ErrBudgetTransition) {
		return "transition", nil
	}
	return out, err
}

package main

import (
	"context"
	"encoding/json"
	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	p "github.com/bdbrown4/agentgate/sdks/go/payments"
	"net/http"
)

func payUser(name string) *ag.Principal {
	scopes := []string{"payments:read", "payments:pay"}
	if name == "buyer" {
		scopes = scopes[1:]
	} else if name == "viewer" {
		scopes = scopes[:1]
	}
	return &ag.Principal{ID: name, Name: name, Scopes: scopes}
}
func (c *consumer) payments(ctx context.Context, r obj) (any, error) {
	var behaviors []string
	if v := r["behaviors"]; v != nil {
		behaviors = stringsOf(v)
	}
	sandbox := p.NewSandboxMethod(behaviors...)
	engine := p.NewPaymentsEngine(c.store, sandbox)
	engine.Budget = &p.SpendBudget{Store: c.store}
	if e := parseAs(r["limits"], &engine.Budget.Limits); e != nil {
		return nil, e
	}
	var err error
	if r["approvals"] == true {
		engine.Approvals, err = ag.NewApprovalGate(ag.ApprovalOptions{Store: c.store, URL: func(id string) string { return site + "/consent/" + id }})
		if err != nil {
			return nil, err
		}
	}
	if r["rule"] != nil {
		var rule ag.PolicyRule
		if e := parseAs(r["rule"], &rule); e != nil {
			return nil, e
		}
		engine.Policy, err = ag.NewToolPolicy([]ag.PolicyRule{rule}, ag.PolicyOptions{})
		if err != nil {
			return nil, err
		}
	}
	g, err := ag.New(ag.Options{Name: "Merchant", URL: site, BasePath: "/api", Verify: func(_ context.Context, k string, _ *http.Request) (*ag.Principal, error) {
		switch k {
		case "alice", "bob", "viewer", "buyer":
			return payUser(k), nil
		}
		return nil, nil
	}})
	if err != nil {
		return nil, err
	}
	_, err = p.MountPayments(g, p.PaymentsSurface{Engine: engine, Merchant: "Café 🥐", Price: p.CatalogPrice(map[string]p.Money{"茶": {Minor: 125, Format: p.MoneyFormat{Code: "USD", Decimals: 2}}}, "v7")})
	if err != nil {
		return nil, err
	}
	var out []any
	var id, approval string
	for _, step := range r["steps"].([]any) {
		s := step.(obj)
		switch s["action"] {
		case "pay":
			var in p.PayInput
			if e := parseAs(s["input"], &in); e != nil {
				return nil, e
			}
			in.Principal = *payUser(str(s["caller"]))
			v, e := engine.Pay(ctx, in)
			if e != nil {
				return nil, e
			}
			if k := str(v["operationId"]); k != "" {
				id = k
			}
			if receipt, ok := v["receipt"].(obj); ok {
				id = str(receipt["operationId"])
			}
			if k := str(v["approvalId"]); k != "" {
				approval = k
			}
			out = append(out, v)
		case "reconcile":
			k := str(s["id"])
			if k == "" {
				k = id
			}
			v, e := engine.Reconcile(ctx, k)
			if e != nil {
				return nil, e
			}
			out = append(out, v)
		case "decide":
			v, e := engine.Approvals.Decide(ctx, approval, str(s["decision"]), payUser("reviewer"))
			if e != nil {
				return nil, e
			}
			out = append(out, v["status"])
		case "http":
			v, e := exchange(ctx, g, s)
			if e != nil {
				return nil, e
			}
			wire := v.(obj)
			var body any
			if e = json.Unmarshal([]byte(str(wire["body"])), &body); e != nil {
				return nil, e
			}
			out = append(out, obj{"status": wire["status"], "body": body})
		}
	}
	total, err := engine.Budget.WindowTotal(ctx, "USD")
	return obj{"total": total, "captures": sandbox.Captures(), "dispatches": sandbox.Dispatches(), "steps": out}, err
}

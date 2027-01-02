package main

import (
	"context"
	"encoding/json"
	"errors"
	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	p "github.com/bdbrown4/agentgate/sdks/go/payments"
	"github.com/bdbrown4/agentgate/sdks/go/state"
	"net/http"
	"strings"
	"time"
)

var recordFailure = errors.New("injected record failure")

type statusFixture struct {
	p.PaymentMethod
	evidence p.Evidence
}

func (m statusFixture) Status(context.Context, string, string) (p.Evidence, error) {
	return m.evidence, nil
}

type receiptSnapshot map[string]any

func (r receiptSnapshot) Get(_ context.Context, id string) (map[string]any, error) {
	if r["operationId"] != id {
		return nil, nil
	}
	return r, nil
}

func (receiptSnapshot) Save(context.Context, map[string]any) error { return nil }

type faultStore struct {
	state.Store
	point          string
	after, persist bool
}

func (s *faultStore) Add(ctx context.Context, key string, v any, ttl time.Duration) (bool, error) {
	added, err := s.Store.Add(ctx, key, v, ttl)
	if err == nil && added && s.point == "budget-index" && strings.HasPrefix(key, "payments:budget:live:") {
		s.point = ""
		return false, recordFailure
	}
	return added, err
}

func (s *faultStore) Set(ctx context.Context, key string, v any, ttl time.Duration) error {
	point := ""
	if strings.HasPrefix(key, "payments:engine:outcome:") {
		point = "outcome"
	}
	if strings.HasPrefix(key, "payments:engine:terms:") {
		point = "terms"
		var row obj
		if err := parseAs(v, &row); err != nil {
			return err
		}
		if str(row["providerReference"]) != "" {
			point = "reference"
		}
	}
	if point != "" && point == s.point {
		if !s.persist || point == "terms" {
			s.point = ""
		}
		if s.after {
			if err := s.Store.Set(ctx, key, v, ttl); err != nil {
				return err
			}
		}
		return recordFailure
	}
	return s.Store.Set(ctx, key, v, ttl)
}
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
	store := c.store
	if point := str(r["fault"]); point != "" {
		store = &faultStore{store, point, r["afterWrite"] == true, r["persistFault"] == true}
	}
	var provider p.PaymentMethod = sandbox
	if input, ok := r["evidence"]; ok {
		var evidence p.Evidence
		if err := parseAs(input, &evidence); err != nil {
			return nil, err
		}
		provider = statusFixture{sandbox, evidence}
	}
	engine := p.NewPaymentsEngine(store, provider)
	if receipt, ok := r["archive"].(obj); ok {
		engine.Receipts = receiptSnapshot(receipt)
	}
	engine.Budget = &p.SpendBudget{Store: store}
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
			if errors.Is(e, recordFailure) {
				out = append(out, "storage-error")
				continue
			}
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
			if f, ok := store.(*faultStore); ok {
				f.point = ""
			}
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

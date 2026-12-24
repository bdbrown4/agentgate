package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	p "github.com/bdbrown4/agentgate/sdks/go/payments"
	"net/http"
	"strings"
	"time"
)

func (c *consumer) acp(ctx context.Context, r obj) (any, error) {
	var behaviors []string
	if v := r["behaviors"]; v != nil {
		behaviors = stringsOf(v)
	}
	sandbox := p.NewSandboxMethod(behaviors...)
	engine := p.NewPaymentsEngine(c.store, sandbox)
	var err error
	if r["approvals"] == true {
		engine.Approvals, err = ag.NewApprovalGate(ag.ApprovalOptions{Store: c.store, URL: func(id string) string { return site + "/consent/" + id }})
		if err != nil {
			return nil, err
		}
	}
	g, err := ag.New(ag.Options{Name: "Merchant", URL: site, BasePath: "/api", Required: true, Verify: func(_ context.Context, key string, _ *http.Request) (*ag.Principal, error) {
		who := payUser("buyer")
		who.ID, who.Name = "alice", "alice"
		switch key {
		case "bob":
			who.ID, who.Name = "bob", "bob"
		case "viewer":
			who.Scopes = []string{"payments:read"}
		case "denied":
			who.Scopes = nil
		case "alice":
		default:
			return nil, nil
		}
		return who, nil
	}})
	if err != nil {
		return nil, err
	}
	money := func(n int64) p.Money { return p.Money{Minor: n, Format: p.MoneyFormat{Code: "USD", Decimals: 2}} }
	shipping := money(100)
	m, err := p.NewSandboxACPMerchant(p.SandboxACPOptions{Name: "Local shop", TokenSecret: "test-only", Shipping: &shipping, Catalog: map[string]p.SandboxACPProduct{
		"tea": {Name: "Tea", Price: money(125)}, "bread": {Name: "Bread", Price: money(460)}}, SignCheckout: func(_ context.Context, t obj) (string, error) {
		return fmt.Sprintf("test-%s-%v", t["id"], t["revision"]), nil
	}})
	if err != nil {
		return nil, err
	}
	var clock int64
	if err = parseAs(r["clock"], &clock); err != nil {
		return nil, err
	}
	_, err = p.MountACP(g, p.ACPSurface{Engine: engine, Store: c.store, Merchant: &m.ACPMerchantHost, Method: func(obj) string { return "sandbox" }, Now: func() time.Time { return time.UnixMilli(clock) }})
	if err != nil {
		return nil, err
	}
	owner := str(r["tokenOwner"])
	if owner == "" {
		owner = "alice"
	}
	token := m.IssueToken(owner, str(r["tokenSession"]))
	r["body"] = strings.ReplaceAll(str(r["body"]), "TEST_TOKEN", token)
	v, err := exchange(ctx, g, r)
	if err != nil {
		return nil, err
	}
	a := v.(obj)
	if r["repeat"] == true {
		a["repeated"], err = exchange(ctx, g, r)
	}
	buf, _ := json.Marshal(a)
	if strings.Contains(string(buf), token) {
		return nil, errors.New("token in response")
	}
	a["dispatches"], a["captures"] = len(sandbox.Dispatches()), sandbox.Captures()
	return a, err
}

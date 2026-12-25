package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

func (c *consumer) federation(ctx context.Context, r obj) (any, error) {
	var checks, credentials atomic.Int32
	invalid := func() obj { return obj{"invalid": true, "checks": checks.Load(), "credentials": credentials.Load()} }
	if r["action"] == "diff" {
		diff, e := gateway.CompareFederationInventories(r["approved"].(obj), r["candidate"].(obj))
		if e != nil {
			return invalid(), nil
		}
		return diff, nil
	}
	opt := gateway.Options{URL: site, Name: "Federation", Required: r["required"] == true, A2A: gateway.AgentOptions{Store: gateway.StateTaskStore{Store: c.store}}}
	if r["noIdentity"] != true {
		opt.Keys = []gateway.APIKey{{Key: "alice", Scopes: []string{"read", "talk"}}, {Key: "bob", Scopes: []string{"talk"}}}
		if tenant, ok := r["tenant"].(string); ok {
			// Keep Alice's fixture key identity and permissions stable so only
			// the tenant changes across reads of the same delegated task.
			opt.Keys = opt.Keys[1:]
			opt.Verify = func(_ context.Context, token string, _ *http.Request) (*gateway.Principal, error) {
				if token != "alice" {
					return nil, nil
				}
				sum := sha256.Sum256([]byte(token))
				short := hex.EncodeToString(sum[:4])
				return &gateway.Principal{ID: "key:" + short, Name: "key-" + short, Scopes: []string{"read", "talk"}, Tenant: tenant}, nil
			}
		}
	}
	if r["scopes"] != nil {
		opt.A2A.Scopes = stringsOf(r["scopes"])
	}
	if r["fallback"] == true {
		opt.A2A.OnMessage = func(*gateway.Call, obj) (obj, error) {
			return obj{"kind": "message", "role": "agent", "messageId": "here", "parts": []obj{{"kind": "text", "text": "local"}}}, nil
		}
	}
	if surfaces, ok := r["surfaces"].(obj); ok {
		for k, v := range surfaces {
			if v == false {
				opt.Disabled = append(opt.Disabled, k)
			}
		}
	}
	if r["approval"] != nil {
		a, e := gateway.NewApprovalGate(gateway.ApprovalOptions{Store: c.store, Require: stringsOf(r["approval"])})
		if e != nil {
			return nil, e
		}
		opt.Approvals = a
	}
	encode := func(v, target any) error { b, _ := json.Marshal(v); return json.Unmarshal(b, target) }
	var review gateway.FederationReview
	var cfg gateway.FederationOptions
	if encode(r["review"], &review) != nil || encode(r, &cfg) != nil {
		return invalid(), nil
	}
	cfg.Store = c.store
	if r["origins"] != nil {
		cfg.Controls.AllowedOrigins = append([]string{}, stringsOf(r["origins"])...)
	}
	if flag, ok := r["enabled"].(bool); ok {
		cfg.Controls.Enabled = &flag
	}
	if r["switch"] != nil {
		cfg.Controls.Check = func(context.Context) (bool, error) {
			x := checks.Add(1)
			if r["switch"] == "error" {
				return false, errors.New("disabled")
			}
			return r["switch"] != "stop" || int(x) <= integer(r["stopAt"]), nil
		}
	}
	headers := func(context.Context) (http.Header, error) {
		credentials.Add(1)
		return http.Header{"authorization": {"Bearer operator"}, "x-service": {"gateway"}, "cookie": {"host-only"}, "host": {"no-site.invalid"},
			"mcp-session-id": {"bogus"}, "proxy-authorization": {"private"}, "mcp-name": {"bogus"}, "a2a-version": {"bogus"}}, nil
	}
	if r["service"] == true {
		for j := range cfg.MCP {
			cfg.MCP[j].Headers = headers
		}
		for j := range cfg.A2A {
			cfg.A2A[j].Headers = headers
		}
	}
	var lock sync.Mutex
	events := []obj{}
	cfg.Controls.OnEvent = func(v obj) { lock.Lock(); defer lock.Unlock(); events = append(events, v) }
	if r["action"] == "plan" {
		v, e := gateway.PlanFederation(opt, cfg, review)
		if e != nil {
			return invalid(), nil
		}
		return v, nil
	}
	inv, e := gateway.NewFederationInventory(review)
	if e != nil {
		return invalid(), nil
	}
	cfg.Inventory = inv
	g, e := gateway.NewFederatedGateway(ctx, opt, cfg)
	result := obj{}
	if e == nil {
		var replies []any
		requests, _ := r["requests"].([]any)
		for _, item := range requests {
			v, err := exchange(ctx, g, item.(obj))
			if err != nil {
				return nil, err
			}
			replies = append(replies, v)
		}
		result["replies"] = replies
		result["plan"], _ = inv.Plan()
	} else {
		if _, err := inv.Snapshot(); err != nil {
			return invalid(), nil
		}
		result["invalid"] = true
	}
	time.Sleep(time.Duration(max(5, integer(r["settleMs"]))) * time.Millisecond)
	result["snapshot"], _ = inv.Snapshot()
	result["summary"], _ = inv.Summary()
	result["checks"], result["credentials"] = checks.Load(), credentials.Load()
	lock.Lock()
	result["events"] = append([]obj{}, events...)
	lock.Unlock()
	return result, nil
}

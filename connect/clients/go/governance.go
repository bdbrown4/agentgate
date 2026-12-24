package main

import (
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"time"
)

func (c *consumer) governance(_ context.Context, r obj) (any, error) {
	if r["action"] == "read" {
		var out obj
		var err error
		if next, yes := r["next"]; yes {
			out, err = gateway.CompareGovernanceReports(r["report"].(obj), next.(obj))
		} else {
			out, err = gateway.SummarizeGovernanceReport(r["report"].(obj))
		}
		if err != nil {
			return nil, nil
		}
		return out, nil
	}
	mode := str(r["mode"])
	label := r["labels"].(obj)
	labels := gateway.GovernanceOptions{Deployment: str(label["deployment"]), Release: str(label["release"])}
	for _, v := range label["declarations"].([]any) {
		labels.Declarations = append(labels.Declarations, v.(obj))
	}
	if mode == "empty" {
		g, err := gateway.New(gateway.Options{Name: "Policy", URL: site})
		if err != nil {
			return nil, err
		}
		return g.BuildGovernanceReport(labels)
	}
	counter := gateway.NewGovernanceCounter()
	for _, v := range []string{"request", "tool_call", "approval", "a2a_message", "tool_call", "unrelated"} {
		counter.OnEvent(obj{"type": v, "agent": "do-not-log-this"})
	}
	policy := gateway.ApprovalOptions{Store: c.store, Require: []string{"reserve"}, TTL: 45 * time.Second, SeparateRequester: true}
	if mode == "all" {
		policy.Require = []string{"*"}
	}
	if mode == "dynamic" {
		policy.Require = nil
		policy.Required = func(string, gateway.Principal) bool { panic("executed matcher") }
	}
	gate, err := gateway.NewApprovalGate(policy)
	if err != nil {
		return nil, err
	}
	limiter, err := gateway.NewRateLimiter(gateway.RateLimitOptions{Max: 20, Window: 30 * time.Second, TrustProxy: true, Store: c.store})
	if err != nil {
		return nil, err
	}
	stop := func(*gateway.Call, obj) (obj, error) { panic("executed callback") }
	g, err := gateway.New(gateway.Options{Name: "Policy", URL: site, AllowImplicitPolicy: mode == "legacy",
		RateLimit: limiter, Approvals: gate, Keys: []gateway.APIKey{{Key: "do-not-log-this"}}, Required: true,
		Origins: []string{"*", "https://reader.example", "https://buyer.example"}, AllowPrivateNetwork: true,
		AllowedHosts: []string{"mirror.example", "proxy.example:8443"}, A2A: gateway.AgentOptions{Scopes: []string{"tasks"}},
		OnEvent: counter.OnEvent, Before: stop, After: func(*gateway.Call, obj, obj) (obj, error) { panic("executed hook") }})
	if err != nil {
		return nil, err
	}
	err = g.UseNamed("shop", "", func(api gateway.PluginAPI) error {
		for _, e := range []error{
			api.Tool(gateway.Tool{Name: "reserve", Scopes: []string{"shop:write", "do-not-log-this secret"}, Title: "do-not-log-this 🍞", Handle: stop}),
			api.Tool(gateway.Tool{Name: "quote", Public: true, Annotations: obj{"readOnlyHint": true, "title": "Price"}, Handle: stop}),
			api.Tool(gateway.Tool{Name: "mail", Public: true, RequiresApproval: true, Handle: stop}),
			api.Resource(gateway.Resource{URI: "doc://do-not-log-this", Name: "Manual", Scopes: []string{"docs"}, Read: stop}),
			api.Prompt(gateway.Prompt{Name: "browse", Get: stop}),
			api.Skill(obj{"id": "suggest", "name": "Suggest", "description": "Suggest an item."}),
		} {
			if e != nil {
				return e
			}
		}
		if mode == "legacy" {
			return api.Tool(gateway.Tool{Name: "old", Handle: stop})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	labels.Activity = counter.Snapshot()
	return g.BuildGovernanceReport(labels)
}

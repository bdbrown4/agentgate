package main

import (
	"context"
	"encoding/json"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func (c *consumer) policy(_ context.Context, r obj) (any, error) {
	var input struct {
		Rules    []gateway.PolicyRule
		Fallback gateway.PolicyEffect
		Steps    []struct {
			Op, Tool, Caller string
			Scopes           []string
			Rule             gateway.PolicyRule
		}
	}
	b, err := json.Marshal(r)
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(b, &input); err != nil {
		return nil, err
	}
	p, err := gateway.NewToolPolicy(input.Rules, gateway.PolicyOptions{IsReadOnly: func(s string) bool { return s == "read" }, DefaultEffect: input.Fallback})
	if err != nil {
		return nil, err
	}
	var previous *gateway.PolicyRule
	out := []any{}
	for _, s := range input.Steps {
		who := gateway.Principal{ID: s.Caller, Name: "test", Scopes: s.Scopes}
		switch s.Op {
		case "pause":
			p.Pause()
			out = append(out, p.Paused())
		case "resume":
			p.Resume()
			out = append(out, p.Paused())
		case "revoke":
			out = append(out, p.Revoke(s.Tool))
		case "add":
			if err = p.AddRule(s.Rule); err != nil {
				return nil, err
			}
			out = append(out, len(p.Rules()))
		case "consume":
			out = append(out, p.Consume(s.Tool, who, previous))
		default:
			f := p.Decide
			if s.Op == "authorize" {
				f = p.Authorize
			}
			d := f(s.Tool, who)
			previous = d.Rule
			out = append(out, []any{d.Effect, d.Reason, d.Consumed})
		}
	}
	return out, nil
}

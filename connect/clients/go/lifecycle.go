package main

import (
	"context"
	"errors"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"strconv"
)

func (c *consumer) lifecycle(ctx context.Context, r obj) (any, error) {
	trace := []any{}
	record := func(step string, value any) { trace = append(trace, []any{step, value}) }
	action := str(r["action"])
	var g *gateway.Gateway
	o := gateway.Options{Name: "Tools", URL: site, Keys: []gateway.APIKey{{Key: "trusted", Scopes: []string{"read"}}}}
	o.Before = func(_ *gateway.Call, args obj) (obj, error) {
		record("before", args)
		switch action {
		case "block":
			return nil, errors.New("private diagnostic")
		case "remove":
			g.Unregister("tools", "fold")
		case "early":
			return r["reply"].(obj), nil
		}
		return nil, nil
	}
	o.After = func(_ *gateway.Call, args obj, _ obj) (obj, error) {
		record("after", args)
		switch action {
		case "error":
			return nil, errors.New("private diagnostic")
		case "replace":
			return r["replacement"].(obj), nil
		}
		return nil, nil
	}
	if r["custom"] == "reject" || r["custom"] == "check" {
		o.Validate = func(schema obj, value any, output bool) error {
			record("validate", schema)
			if r["custom"] == "reject" {
				return errors.New("declined")
			}
			return gateway.Validate(schema, value, output)
		}
	}
	g, err := gateway.New(o)
	if err != nil {
		return nil, err
	}
	tool := gateway.Tool{Name: "fold", Description: "Price it.", InputSchema: r["input"].(obj), OutputSchema: r["schema"].(obj),
		Handle: func(call *gateway.Call, args obj) (obj, error) {
			record("run", obj{"args": args, "mark": call.Meta["mark"]})
			if action == "fail" {
				return nil, errors.New("private diagnostic")
			}
			return r["reply"].(obj), nil
		}}
	if r["hidden"] == true {
		tool.Scopes = []string{"read"}
	} else {
		tool.Public = true
	}
	if r["parser"] == true {
		tool.ParseInput = func(ctx context.Context, args obj) (obj, error) {
			record("parse", args)
			switch action {
			case "reject":
				return nil, gateway.InputIssue("qty: invalid")
			case "fault":
				return nil, errors.New("private diagnostic")
			case "retire":
				g.Unregister("tools", "fold")
			}
			qty, e := strconv.Atoi(str(args["qty"]))
			return obj{"count": qty}, e
		}
	}
	if err := g.Tool(tool); err != nil {
		return obj{"declared": false}, nil
	}
	result, err := exchange(ctx, g, r["request"].(obj))
	return obj{"declared": true, "response": result, "trace": trace}, err
}

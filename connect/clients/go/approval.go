package main

import (
	"context"
	"errors"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"time"
)

const site = "https://review.example"

func exchange(ctx context.Context, g http.Handler, r obj) (any, error) {
	req := httptest.NewRequestWithContext(ctx, str(r["method"]), site+str(r["path"]), strings.NewReader(str(r["body"])))
	for k, v := range r["headers"].(obj) {
		if strings.EqualFold(k, "host") {
			req.Host = str(v)
			continue
		}
		req.Header.Set(k, str(v))
	}
	req.RemoteAddr = "127.0.0.1:1234"
	if ip := str(r["remote"]); ip != "" {
		req.RemoteAddr = ip + ":1234"
	}
	res := httptest.NewRecorder()
	g.ServeHTTP(res, req)
	h := obj{}
	for k, v := range res.Header() {
		h[strings.ToLower(k)] = strings.Join(v, ", ")
	}
	return obj{"headers": h, "body": res.Body.String(), "status": res.Code}, nil
}
func reviewer(name string) *gateway.Principal {
	if name == "" {
		return nil
	}
	p := gateway.Principal{ID: name, Name: name, Tenant: "bakery"}
	if name == "outside" {
		p.Tenant = "other"
	}
	if name == "admin" {
		p.Scopes = []string{"approvals:admin"}
	}
	return &p
}
func (c *consumer) approval(ctx context.Context, r obj) (any, error) {
	opts := gateway.ApprovalOptions{Store: c.store, TTL: time.Duration(integer(r["ttlMs"])) * time.Millisecond, PendingLimit: integer(r["limit"]),
		URL: func(id string) string { return site + "/api/review/" + id }}
	if opts.PendingLimit == 0 {
		opts.PendingLimit = 100
	}
	if r["action"] == "http" {
		opts.URL = nil
		opts.Path = "/review"
		opts.SeparateRequester = true
		opts.CSRFSecret = "fixture-only"
		opts.Require = []string{"reserve"}
		opts.Describe = func(string, any) string { return "Hold <one> loaf." }
		if r["noSession"] != true {
			opts.AuthenticateApprover = func(req *http.Request, _ obj) (*gateway.Principal, error) {
				return reviewer(req.Header.Get("x-reviewer")), nil
			}
		}
		opts.Channels = []gateway.ApprovalChannel{{Name: "offline", Deliver: func(context.Context, gateway.ApprovalRequest) (obj, error) { return nil, nil }},
			{Name: "host", Deliver: func(_ context.Context, d gateway.ApprovalRequest) (obj, error) {
				if d.Arguments.(obj)["channel"] != true {
					return nil, nil
				}
				return obj{"content": []obj{{"type": "text", "text": "Sent"}}, "isError": true}, nil
			}}}
	}
	a, err := gateway.NewApprovalGate(opts)
	if err != nil {
		return nil, err
	}
	id := str(r["id"])
	switch str(r["action"]) {
	case "get":
		return a.Get(ctx, id)
	case "revoke":
		return a.Revoke(ctx, id)
	case "decide":
		return a.Decide(ctx, id, str(r["decision"]), reviewer(str(r["reviewer"])))
	case "check":
		return a.Check(ctx, *reviewer(str(r["caller"])), str(r["tool"]), r["args"], gateway.ApprovalCheck{Independent: r["independent"] == true, Revision: str(r["revision"])})
	case "http":
		var metrics *gateway.MCPAnalytics
		events := []gateway.MCPCount{}
		if r["analytics"] != nil {
			metrics, err = gateway.NewMCPAnalytics(gateway.MCPAnalyticsOptions{
				Classify: func(req *http.Request) string {
					hint := req.Header.Get("x-hint")
					if hint == "throw" {
						panic("classifier offline")
					}
					return hint
				},
				OnCount: func(row gateway.MCPCount) { events = append(events, row); panic("sink offline") },
			})
			if err != nil {
				return nil, err
			}
		}
		g, err := gateway.New(gateway.Options{Name: "Approval test", URL: site, BasePath: "/api", Approvals: a, MCPAnalytics: metrics,
			Verify: func(_ context.Context, k string, _ *http.Request) (*gateway.Principal, error) {
				if k == "alice" || k == "bob" {
					return reviewer(k), nil
				}
				return nil, nil
			}})
		if err != nil {
			return nil, err
		}
		if err = g.Tool(gateway.Tool{Name: "reserve", Description: "Request a hold", Public: true, ParseInput: func(ctx context.Context, args obj) (obj, error) {
			if text, ok := args["quantity"].(string); ok {
				units, err := strconv.Atoi(text)
				return obj{"units": units}, err
			}
			return args, nil
		}, Handle: func(call *gateway.Call, args obj) (obj, error) {
			n, err := c.store.Incr(call, "effects", 0)
			return obj{"content": []obj{{"type": "text", "text": "Executed"}}, "structuredContent": obj{"executed": n, "units": args["units"]}}, err
		}}); err != nil {
			return nil, err
		}
		if metrics != nil {
			if err = g.Tool(gateway.Tool{Name: "quote", Description: "Local quote", Public: true, Handle: func(call *gateway.Call, args obj) (obj, error) {
				return obj{"content": []obj{{"type": "text", "text": "private"}}, "isError": args["fail"] == true, "structuredContent": obj{"approval": obj{"status": "pending"}}}, nil
			}}); err != nil {
				return nil, err
			}
			responses := []any{}
			for _, req := range r["analytics"].([]any) {
				reply, err := exchange(ctx, g, req.(obj))
				if err != nil {
					return nil, err
				}
				responses = append(responses, reply)
			}
			return obj{"events": events, "snapshot": metrics.Snapshot(), "responses": responses}, nil
		}
		return exchange(ctx, g, r)
	}
	return nil, errors.New("unknown approval action")
}

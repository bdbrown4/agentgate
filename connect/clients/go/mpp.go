package main

import (
	"context"
	"encoding/json"
	"errors"
	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	p "github.com/bdbrown4/agentgate/sdks/go/payments"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"time"
)

type mppFixture struct {
	*p.SandboxMPPMethod
	verified, delivered atomic.Int64
}

func (m *mppFixture) Verify(ctx context.Context, challenge, payload obj) (string, error) {
	m.verified.Add(1)
	return m.SandboxMPPMethod.Verify(ctx, challenge, payload)
}
func (c *consumer) mpp(ctx context.Context, r obj) (any, error) {
	sandbox, _ := p.NewSandboxMPPMethod("local-sandbox-only")
	method := &mppFixture{SandboxMPPMethod: sandbox}
	options := p.MPPOptions{Store: c.store, Methods: []p.MPPMethod{method}, Realm: "review.example", ChallengeKey: "fixture-mpp-key", DefaultMethod: "sandbox"}
	if t, ok := r["clock"].(float64); ok {
		options.Now = func() time.Time { return time.UnixMilli(int64(t)) }
	}
	if t, ok := r["lease"].(float64); ok {
		options.Lease = time.Duration(t*1000) * time.Millisecond
	}
	m, e := p.NewMPP(options)
	if e != nil {
		return nil, e
	}
	v, _ := r["value"].(obj)
	s := str(r["value"])
	check := func() (any, error) {
		switch r["action"] {
		case "constants":
			return []any{p.MPPDraft, p.MPPMCPBinding, method.Capabilities()}, nil
		case "parse":
			return p.ParseChallenge(s)
		case "serialize":
			return p.SerializeChallenge(v)
		case "decode":
			return p.DecodeCredential(s)
		case "issue":
			var fields p.MPPIssueOptions
			if e := parseAs(r["options"], &fields); e != nil {
				return nil, e
			}
			return m.Issue(v, fields)
		case "authorize":
			ch, e := p.ParseChallenge(s)
			if e != nil {
				return nil, e
			}
			return p.EncodeCredential(obj{"challenge": s, "payload": sandbox.Issue(str(ch["id"]))})
		case "verify":
			return m.Verify(ctx, s, r["request"].(obj), str(r["paymentMethod"]))
		case "renew":
			return m.Renew(ctx, v)
		case "record":
			return m.Record(ctx, v, r["delivered"].(obj))
		case "fail":
			return m.Fail(ctx, v, str(r["state"]))
		case "outcome":
			return m.Outcome(ctx, s)
		case "http":
		default:
			return nil, errors.New("unknown MPP action")
		}
		auth := r["auth"] == true
		opts := ag.Options{Name: "Pay", URL: site, BasePath: "/api"}
		if auth {
			opts.Keys = []ag.APIKey{{Key: "alice"}, {Key: "bob"}}
		}
		g, e := ag.New(opts)
		if e != nil {
			return nil, e
		}
		deliver := func(d p.MPPDelivery) (obj, error) {
			method.delivered.Add(1)
			if n, ok := r["delay"].(float64); ok {
				time.Sleep(time.Millisecond * time.Duration(n))
			}
			if r["failure"] != nil {
				return nil, errors.New("private provider error")
			}
			return obj{"source": "report", "id": d.FulfillmentID}, nil
		}
		config := p.MPPResource{MPP: m, Path: "/report", Method: str(r["verb"]), Description: `Daily "index"`, Auth: &auth,
			Price: p.Money{Minor: 175, Format: p.MoneyFormat{Code: "USD", Decimals: 2}},
			OnDeliveryFailure: func(_ error, _ p.MPPDelivery) string {
				if r["failure"] == "throws" {
					panic("secret")
				}
				return str(r["failure"])
			},
			Deliver: func(req *http.Request, d p.MPPDelivery) (*http.Response, error) {
				data, e := deliver(d)
				if e != nil {
					return nil, e
				}
				raw, _ := json.Marshal(data)
				return &http.Response{StatusCode: 201, Body: io.NopCloser(strings.NewReader(string(raw))), Header: http.Header{"X-Report": {"ready"}, "Content-Type": {"application/json"}}}, nil
			},
			MCPTool: &p.MPPTool{Name: "paid_report", InputSchema: obj{"type": "object"},
				Deliver: func(_ context.Context, args obj, d p.MPPDelivery) (obj, error) {
					data, e := deliver(d)
					if e != nil {
						return nil, e
					}
					data["arg"] = args["q"]
					return obj{"data": data}, nil
				}}}
		if r["custom"] != nil {
			config.Request = func(*http.Request) (obj, error) { return obj{"edition": r["custom"]}, nil }
		}
		if e = p.MountMPP(g, config); e != nil {
			return nil, e
		}
		res, e := exchange(ctx, g, r)
		if e != nil {
			return nil, e
		}
		x := res.(obj)
		x["verifies"] = method.verified.Load()
		x["deliveries"] = method.delivered.Load()
		return x, nil
	}
	out, e := check()
	if e != nil {
		if detail, ok := e.(*p.MPPError); ok {
			return obj{"refused": true, "code": detail.Code}, nil
		}
	}
	return out, e
}

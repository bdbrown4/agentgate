package main

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func (c *consumer) cancel(ctx context.Context, r obj) (any, error) {
	calls := r["calls"].([]any)
	ctx, stop := context.WithTimeout(ctx, 5*time.Second)
	defer stop()
	entered := make(chan struct{}, len(calls))
	release := make(chan struct{})
	var unlock sync.Once
	open := func() { unlock.Do(func() { close(release) }) }
	defer open()
	trace := []string{}
	var mu sync.Mutex
	step := func(phase string) {
		mu.Lock()
		trace = append(trace, phase)
		mu.Unlock()
		if r["phase"] == phase {
			entered <- struct{}{}
			<-release
		}
	}
	metrics, err := gateway.NewMCPAnalytics(gateway.MCPAnalyticsOptions{})
	if err != nil {
		return nil, err
	}
	opts := gateway.Options{Name: "Deadline", MCPAnalytics: metrics, URL: site, Keys: []gateway.APIKey{{Key: "alice"}, {Key: "bob"}},
		Before: func(*gateway.Call, obj) (obj, error) { step("before"); return nil, nil },
		After:  func(*gateway.Call, obj, obj) (obj, error) { step("after"); return nil, nil }}
	if r["phase"] == "approval" {
		gate, err := gateway.NewApprovalGate(gateway.ApprovalOptions{Store: c.store, Path: "/review", CSRFSecret: "fixture-only", Require: []string{"fold"},
			Channels: []gateway.ApprovalChannel{{Name: "fixture", Deliver: func(context.Context, gateway.ApprovalRequest) (obj, error) { step("approval"); return nil, nil }}}})
		if err != nil {
			return nil, err
		}
		opts.Approvals = gate
	}
	g, err := gateway.New(opts)
	if err != nil {
		return nil, err
	}
	err = g.Tool(gateway.Tool{Name: "fold", Public: true, TimeoutMS: integer(r["timeout"]), InputSchema: obj{"type": "object"},
		ParseInput: func(_ context.Context, args obj) (obj, error) { step("parse"); return args, nil },
		Handle: func(*gateway.Call, obj) (obj, error) {
			step("run")
			return obj{"content": []obj{{"type": "text", "text": "done"}}}, nil
		}})
	if err != nil {
		return nil, err
	}
	finish := make([]chan struct{}, len(calls))
	replies := make([]any, len(calls))
	for i, v := range calls {
		finish[i] = make(chan struct{})
		go func() {
			defer close(finish[i])
			replies[i], _ = exchange(ctx, g, v.(obj))
		}()
	}
	for range calls {
		select {
		case <-entered:
		case <-ctx.Done():
			return nil, errors.New("callback not entered: " + str(r["phase"]))
		}
	}
	ack := 0
	if req, ok := r["cancel"].(obj); ok {
		out, err := exchange(ctx, g, req)
		if err != nil {
			return nil, err
		}
		ack = out.(obj)["status"].(int)
	}
	if ms := integer(r["delay"]); ms > 0 {
		time.Sleep(time.Duration(ms) * time.Millisecond)
	}
	if r["wait"] == true {
		select {
		case <-finish[0]:
		case <-ctx.Done():
			return nil, errors.New("cancellation blocked: " + str(r["phase"]))
		}
	}
	open()
	for _, done := range finish {
		select {
		case <-done:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	mu.Lock()
	defer mu.Unlock()
	return obj{"ack": ack, "replies": replies, "counts": metrics.Snapshot(), "trace": append([]string{}, trace...)}, nil
}

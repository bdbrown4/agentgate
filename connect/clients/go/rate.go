package main

import (
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

func (c *consumer) rate(ctx context.Context, r obj) (any, error) {
	opt := gateway.RateLimitOptions{Max: int64(integer(r["max"])), Window: time.Duration(integer(r["windowMs"])) * time.Millisecond, TrustProxy: r["trust"] == true}
	if r["local"] != true {
		opt.Store = c.store
	}
	rate, err := gateway.NewRateLimiter(opt)
	if err != nil {
		return nil, err
	}
	var count atomic.Int32
	parallel := r["parallel"] == true
	g, err := gateway.New(gateway.Options{Name: "Quota test", URL: site, Required: r["required"] == true,
		Keys: []gateway.APIKey{{Key: "static"}}, RateLimit: rate,
		Verify: func(ctx context.Context, k string, _ *http.Request) (*gateway.Principal, error) {
			count.Add(1)
			if parallel {
				time.Sleep(150 * time.Millisecond)
			}
			if k == "renewed" {
				k = "alice"
			}
			if k == "alice" || k == "bob" {
				return reviewer(k), nil
			}
			return nil, nil
		}})
	if err != nil {
		return nil, err
	}
	reqs := r["requests"].([]any)
	replies := make([]any, len(reqs))
	var wg sync.WaitGroup
	for i, v := range reqs {
		do := func() { replies[i], _ = exchange(ctx, g, v.(obj)) }
		if parallel {
			wg.Go(do)
		} else {
			do()
		}
	}
	wg.Wait()
	return obj{"checked": count.Load(), "replies": replies}, nil
}

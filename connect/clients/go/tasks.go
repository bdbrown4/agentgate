package main

import (
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"time"
)

func (c *consumer) tasks(ctx context.Context, r obj) (any, error) {
	switch r["action"] {
	case "reply":
		var modes []string
		if r["modes"] != nil {
			modes = stringsOf(r["modes"])
		}
		parts, err := gateway.A2AReplyParts(r["value"], modes)
		return obj{"modes": gateway.A2AReplyModes(modes), "parts": parts}, err
	case "evict":
		s := gateway.MemoryTaskStore{Limit: 2}
		for _, id := range []string{"a", "b", "a", "c"} {
			if err := s.Set(ctx, obj{"id": id}); err != nil {
				return nil, err
			}
		}
		var out []bool
		for _, id := range []string{"a", "b", "c"} {
			v, err := s.Get(ctx, id)
			if err != nil {
				return nil, err
			}
			out = append(out, v != nil)
		}
		return out, nil
	}
	tasks := gateway.StateTaskStore{Store: c.store, TTL: time.Duration(integer(r["ttlMs"])) * time.Millisecond}
	var scopes []string
	if r["scopes"] != nil {
		scopes = stringsOf(r["scopes"])
	}
	g, err := gateway.New(gateway.Options{URL: site, Name: "A2A test", Required: r["allowAnonymous"] != true,
		Keys: []gateway.APIKey{{Key: "alice", Scopes: []string{"talk"}}, {Key: "bob"}},
		A2A:  gateway.AgentOptions{Store: tasks, Scopes: scopes, OnMessage: func(*gateway.Call, obj) (obj, error) { return r["event"].(obj), nil }}})
	if err != nil {
		return nil, err
	}
	return exchange(ctx, g, r)
}

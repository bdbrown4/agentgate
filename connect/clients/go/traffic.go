package main

import (
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"io"
	"net/http"
	"net/http/httptest"
)

func (c *consumer) traffic(ctx context.Context, r obj) (any, error) {
	invalid := obj{"invalid": true}
	if r["action"] == "count" {
		events := []gateway.AgentCount{}
		hours := integer(r["hours"])
		counter, err := gateway.NewAgentCounter(gateway.CounterOptions{Hours: &hours, BasePath: str(r["basePath"]), DomainRoot: r["domainRoot"] == true, OnCount: func(v gateway.AgentCount) {
			events = append(events, v)
			if r["broken"] == true {
				panic("offline")
			}
		}})
		if err != nil {
			return invalid, nil
		}
		var reqs []*http.Request
		for _, v := range r["requests"].([]any) {
			x := v.([]any)
			req := httptest.NewRequestWithContext(ctx, str(x[0]), site+str(x[1]), nil)
			req.Header.Set("X-API-Key", "private")
			reqs = append(reqs, req)
		}
		for _, v := range r["calls"].([]any) {
			x := v.([]any)
			opts := gateway.CountOptions{Markdown: x[3] == true}
			if x[2] != nil {
				opts.Original = reqs[integer(x[2])]
			}
			counter.Record(reqs[integer(x[0])], integer(x[1]), opts)
		}
		return obj{"events": events, "snapshot": counter.Snapshot()}, nil
	}
	var off []string
	if r["off"] != nil {
		off = stringsOf(r["off"])
	}
	g, err := gateway.New(gateway.Options{Name: "Bakery", URL: site, BasePath: "/api", Disabled: off, Guides: gateway.Guides{Agents: true, AgentsMarkdown: true}})
	if err != nil {
		return nil, err
	}
	if r["custom"] == true {
		if err := g.Route("GET", "/llms.txt", false, func(w http.ResponseWriter, _ *http.Request, _ gateway.Principal) { io.WriteString(w, "secret") }); err != nil {
			return nil, err
		}
	}
	var seen any
	opts := gateway.PublicDocumentOptions{Documents: stringsOf(r["documents"]), Origins: stringsOf(r["origins"]), Signals: map[string]string{}}
	for k, v := range r["signals"].(obj) {
		opts.Signals[k] = str(v)
	}
	if r["render"] == true {
		opts.Render = http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			seen = obj{"method": req.Method, "url": req.URL.String(), "headers": lowerHeaders(req.Header)}
			if extra, ok := r["extra"].(obj); ok {
				for k, v := range extra {
					w.Header().Set(k, str(v))
				}
			}
			_, _ = io.WriteString(w, "static")
		})
	}
	handle, err := g.PublicDocumentHandler(opts)
	if err != nil {
		return invalid, nil
	}
	req := httptest.NewRequestWithContext(ctx, str(r["method"]), site+str(r["path"]), nil)
	for k, v := range r["headers"].(obj) {
		req.Header.Set(k, str(v))
	}
	res := httptest.NewRecorder()
	if !handle(res, req) {
		return obj{"skip": true}, nil
	}
	return obj{"headers": lowerHeaders(res.Header()), "status": res.Code, "body": res.Body.Len() > 0, "seen": seen}, nil
}

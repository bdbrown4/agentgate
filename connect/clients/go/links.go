package main

import (
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"net/http"
	"net/http/httptest"
	"strings"
)

func lowerHeaders(h http.Header) obj {
	result := obj{}
	for k, v := range h {
		result[strings.ToLower(k)] = strings.Join(v, ", ")
	}
	return result
}
func (c *consumer) links(ctx context.Context, r obj) (any, error) {
	invalid := obj{"invalid": true}
	if r["action"] == "markdown" {
		res := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(ctx, str(r["method"]), site, nil)
		req.Header.Set("Accept", str(r["accept"]))
		for k, v := range r["headers"].(obj) {
			res.Header().Set(k, str(v))
		}
		var count func(string) int
		if r["tokens"] == true {
			count = gateway.EstimateMarkdownTokens
		}
		if r["exact"] != nil {
			count = func(string) int { return integer(r["exact"]) }
		}
		rendered := 0
		handled, err := gateway.NegotiateMarkdown(res, req, func(_ *http.Request) (*string, error) {
			rendered++
			if value, ok := r["body"].(string); ok {
				return &value, nil
			}
			return nil, nil
		}, count)
		if err != nil {
			return invalid, nil
		}
		out := obj{"rendered": rendered, "preferred": gateway.PrefersMarkdown(str(r["accept"]))}
		if handled {
			out["headers"] = lowerHeaders(res.Header())
			out["body"] = res.Body.String()
		}
		return out, nil
	}
	var disabled []string
	if r["off"] != nil {
		disabled = stringsOf(r["off"])
	}
	g, err := gateway.New(gateway.Options{Name: "Buns & rolls", URL: site, BasePath: "/api", Guides: gateway.Guides{Agents: true, AgentsMarkdown: true}, Disabled: disabled})
	if err != nil {
		return nil, err
	}
	page := gateway.Page{Absolute: r["absolute"] == true}
	if p, ok := r["page"].(obj); ok {
		page.Links = map[string]string{}
		if links, ok := p["links"].(obj); ok {
			for k, v := range links {
				page.Links[k] = str(v)
			}
		}
		page.MarkdownURL = str(p["markdownUrl"])
	}
	var n gateway.NoticeOptions
	if err := decodeMarkup(r["notice"], &n); err != nil {
		return nil, err
	}
	n.Page = page
	notice, err := g.AgentNotice(n)
	if err != nil {
		return invalid, nil
	}
	h := http.Header{}
	for _, k := range []string{"link", "vary"} {
		if v, ok := r[k].(string); ok {
			h.Set(k, v)
		}
	}
	if err := g.DiscoveryHeaders(h, page); err != nil {
		return invalid, nil
	}
	headers := lowerHeaders(h)
	if err := g.DiscoveryHeaders(h, page); err != nil {
		return nil, err
	}
	targets, err := g.DiscoveryTargets(page)
	if err != nil {
		return invalid, nil
	}
	head, err := g.HeadTags(page)
	if err != nil {
		return invalid, nil
	}
	return obj{"targets": targets, "head": head, "headers": headers, "again": lowerHeaders(h), "parsed": gateway.ParseLinkHeader(h.Get("Link")), "notice": notice, "robots": g.RobotsTxt(), "tag": g.CatalogLinkTag()}, nil
}

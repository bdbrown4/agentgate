package main

import (
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/payments"
	"net/http/httptest"
)

func (c *consumer) host(ctx context.Context, r obj) (any, error) {
	if r["constants"] == true {
		modified := gateway.DocumentPaths()
		delete(modified, "llms")
		return obj{"paths": gateway.DocumentPaths(), "schema": gateway.ServerCardSchemaURL,
			"mandates": payments.AP2Versions(),
			"media":    []string{gateway.ServerCardType, gateway.AgentCardType, gateway.CatalogType}}, nil
	}
	var keys []gateway.APIKey
	for _, raw := range r["keys"].([]any) {
		k := raw.(obj)
		scopes := []string{}
		for _, s := range k["scopes"].([]any) {
			scopes = append(scopes, str(s))
		}
		keys = append(keys, gateway.APIKey{Key: str(k["key"]), Name: str(k["name"]), Scopes: scopes})
	}
	g, err := gateway.New(gateway.Options{Name: "Host", URL: site, BasePath: "/api", Keys: keys, Required: r["required"] == true, ServerCardURL: str(r["card"]), Version: "1.0.0"})
	if err != nil {
		return nil, err
	}
	unused := func(*gateway.Call, obj) (obj, error) { panic("discovery must not call a handler") }
	for _, e := range []error{
		g.Tool(gateway.Tool{Name: "price", InputSchema: obj{"type": "object"}, Public: true, Handle: unused}),
		g.Tool(gateway.Tool{Name: "reserve", InputSchema: obj{"type": "object"}, Scopes: []string{"read", "edit"}, Handle: unused}),
		g.Resource(gateway.Resource{URI: "shop://menu", Name: "Menu", Read: unused, Scopes: []string{"read"}}),
		g.Prompt(gateway.Prompt{Name: "browse", Get: unused, Scopes: []string{"read"}}),
	} {
		if e != nil {
			return nil, e
		}
	}
	if str(r["path"]) != "" {
		return exchange(ctx, g, r)
	}
	req := httptest.NewRequestWithContext(ctx, "GET", site+"/host", nil)
	for k, v := range r["headers"].(obj) {
		req.Header.Set(k, str(v))
	}
	w := httptest.NewRecorder()
	p := g.RequireAuth(w, req)
	if p == nil {
		return obj{"status": w.Code, "challenge": w.Header().Get("WWW-Authenticate")}, nil
	}
	id := p.ID
	if p.Anonymous {
		id = "guest"
	}
	d, _ := g.DecideToolCall(*p, "reserve")
	price, _ := g.DecideToolCall(*p, "price")
	_, known := g.DecideToolCall(*p, "missing")
	var reason any
	if !d.Allowed {
		reason = d.Reason
	}
	names := []string{}
	for _, t := range g.Visible("tools", *p) {
		names = append(names, str(t["name"]))
	}
	return obj{"id": id, "name": p.Name, "scopes": append([]string{}, p.Scopes...), "anonymous": p.Anonymous,
		"allow": d.Allowed, "reason": reason, "requiredScopes": append([]string{}, d.RequiredScopes...),
		"visible": names, "price": price.Allowed, "resource": g.CanRead(*p, "resources", "shop://menu"),
		"prompt": g.CanRead(*p, "prompts", "browse"), "unknown": known || g.CanRead(*p, "prompts", "missing"),
		"card": g.MCPServerCardURL()}, nil
}

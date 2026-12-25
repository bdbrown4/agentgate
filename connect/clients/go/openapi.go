package main

import (
	"context"
	"encoding/json"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func (c *consumer) openapi(ctx context.Context, r obj) (any, error) {
	o := gateway.OpenAPIOptions{BaseURL: str(r["endpoint"]), Filter: func(op gateway.OpenAPIOperation) bool { return op.OperationID != "omit" },
		Headers:                 func(gateway.OpenAPIOperation) map[string]string { return map[string]string{"X-Host-Code": "host"} },
		UpstreamAuth:            func(context.Context) (string, error) { return "Bearer service-test", nil },
		IncludeSensitiveHeaders: r["sensitive"] == true, Public: func(gateway.OpenAPIOperation) bool { return r["implicit"] != true },
		RequireApproval: func(op gateway.OpenAPIOperation) bool { return op.Method == "delete" },
		Scopes: func(op gateway.OpenAPIOperation) []string {
			if op.OperationID == "private" || op.OperationID == "create" {
				return []string{"api"}
			}
			return nil
		}}
	if r["rename"] == true {
		o.Name = func(op gateway.OpenAPIOperation) string { return "new!" + op.OperationID }
	}
	source := r["doc"]
	if r["raw"] == true {
		raw, _ := json.Marshal(source)
		source = string(raw)
		o.ParseDocument = func(s string) (obj, error) { var doc obj; err := json.Unmarshal([]byte(s), &doc); return doc, err }
	}
	tools, err := gateway.ImportOpenAPITools(source, o)
	if err != nil {
		return obj{"invalid": true}, nil
	}
	gate, err := gateway.NewApprovalGate(gateway.ApprovalOptions{Store: c.store})
	if err != nil {
		return nil, err
	}
	g, err := gateway.New(gateway.Options{Name: "Import", URL: site, Approvals: gate, Keys: []gateway.APIKey{{Key: "agent-key", Scopes: []string{"api"}}}})
	if err != nil {
		return nil, err
	}
	for _, t := range tools {
		if err = g.Tool(t); err != nil {
			return obj{"invalid": true}, nil
		}
	}
	return exchange(ctx, g, r)
}

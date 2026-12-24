package main

import (
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func (c *consumer) schema(_ context.Context, request obj) (any, error) {
	results := []bool{}
	for _, raw := range request["rows"].([]any) {
		row := raw.([]any)
		results = append(results, gateway.ValidateWithOptions(row[0].(obj), row[1], false, row[2].(bool)) == nil)
	}
	return results, nil
}

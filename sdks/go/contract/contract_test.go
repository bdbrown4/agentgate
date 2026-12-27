package contract_test

import (
	"context"
	"errors"
	"github.com/bdbrown4/agentgate/sdks/go/contract"
	"testing"
)

func TestSnapshotSurvivesMutatedMapOnAdapterError(t *testing.T) {
	observed := contract.Object{"orders": contract.Object{"count": 0}}
	calls := 0
	options := contract.Options{
		Tool: "quote_cart", Input: contract.Object{}, Expected: contract.Object{"total": 2000},
		Observe: func(context.Context) (contract.Object, error) { return observed, nil },
		Exchange: func(context.Context, contract.Request) (contract.Response, error) {
			calls++
			observed["orders"].(contract.Object)["count"] = 1
			return contract.Response{}, errors.New("private detail")
		},
	}
	if _, err := contract.RunReadOnly(t.Context(), options); err == nil || calls != 0 {
		t.Fatal("missing browser should stop setup")
	}
	options.WebMCP = func(context.Context, string, contract.Object) (contract.Outcome, error) {
		t.Fatal("must stop after state change")
		return contract.Outcome{}, nil
	}
	_, err := contract.RunReadOnly(t.Context(), options)
	if err == nil || err.Error() != "Read-only contract failed: mcp/state" || calls != 1 {
		t.Fatal("unexpected contract failure", err)
	}
}

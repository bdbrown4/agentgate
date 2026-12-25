package payments

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

func TestSpendLimitJSONRoundTrip(t *testing.T) {
	zero, operation, window := int64(0), int64(250), int64(300)
	limits := []SpendLimit{
		{Currency: "USD", Decimals: 2, PerOperation: &operation, PerWindow: &window, WindowSeconds: 3600},
		{Currency: "JPY", Decimals: 0, PerWindow: &zero},
		{Currency: "EUR", Decimals: 2},
	}
	body, err := json.Marshal(limits)
	if err != nil {
		t.Fatal(err)
	}
	var decoded []SpendLimit
	if err := json.Unmarshal(body, &decoded); err != nil || !reflect.DeepEqual(decoded, limits) {
		t.Fatalf("round trip %s: %+v (%v)", body, decoded, err)
	}
	store := state.NewMemoryStore()
	defer store.Dispose()
	b := SpendBudget{Store: store, Limits: decoded}
	var exceeded *BudgetExceededError
	if _, err := b.Reserve(t.Context(), testHold("over", 251)); !errors.As(err, &exceeded) {
		t.Fatalf("per-operation cap lost: %v", err)
	}
	if _, err := b.Reserve(t.Context(), testHold("first", 250)); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Reserve(t.Context(), testHold("second", 51)); !errors.As(err, &exceeded) {
		t.Fatalf("per-window cap lost: %v", err)
	}
}

func TestSpendLimitJSONRejectsInvalidSettingsWithoutChangingActiveLimit(t *testing.T) {
	const prefix = `{"currency":"USD","decimals":2,`
	for _, data := range []string{
		prefix + `"per_window":1000}`,
		prefix + `"PerOperation":1000}`,
		prefix + `"perWindow":1000,"per\u0057indow":9000}`,
		prefix + `"perOperation":null}`,
		prefix + `"perWindow":-1}`,
		prefix + `"perWindow":0.25}`,
		prefix + `"perWindow":9007199254740992}`,
		prefix + `"windowSeconds":0}`,
		`{"currency":"USD"}`,
		`{"decimals":2}`,
		`{"currency":"EUR","decimals":20}`,
		`null`,
	} {
		cap := int64(100)
		current := SpendLimit{Currency: "USD", Decimals: 2, PerWindow: &cap}
		if err := json.Unmarshal([]byte(data), &current); err == nil || current.Currency != "USD" || current.Decimals != 2 || current.PerWindow != &cap || cap != 100 {
			t.Fatalf("bad limit %s, resulting setting %+v, error %v", data, current, err)
		}
	}
}

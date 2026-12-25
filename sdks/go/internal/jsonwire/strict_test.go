package jsonwire

import (
	"strings"
	"testing"
)

func TestStrictObjectRejectsLossyValues(t *testing.T) {
	for _, raw := range []string{
		`{"value":"\ud800"}`, `{"\udfff":true}`, `{"value":"\ud800\ud800"}`,
		`{"value":"\ud800\\udc00"}`, `{"value":"\ud800x\udc00"}`, `{"value":"\ud800\u0061"}`,
		`{"value":` + strings.Repeat("9", 309) + "}",
	} {
		if _, err := StrictObject([]byte(raw)); err == nil {
			t.Fatalf("accepted lossy input %q", raw)
		}
	}
	valid, err := StrictObject([]byte(`{"\ud83c\uDF5E":"🍞","literal":"\\ud800","boundary":"\uD7ff\ue000"}`))
	if err != nil || valid["🍞"] != "🍞" || valid["literal"] != `\ud800` || valid["boundary"] != "\ud7ff\ue000" {
		t.Fatalf("valid Unicode was not preserved: %#v, %v", valid, err)
	}
}

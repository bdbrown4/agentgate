package gateway

import (
	"errors"
	"testing"
)

func TestValidationSharesBudgetAcrossBranches(t *testing.T) {
	// Each branch fits the input budget in isolation. A successful first
	// branch must not hide an exhausted budget in the second one.
	rows := make([]any, 26_000)
	branch := Object{"type": "array", "items": true}
	schema := Object{"anyOf": []any{branch, branch}}
	if err := Validate(schema, rows, false); !errors.Is(err, errWorkLimit) {
		t.Fatalf("combined input budget: %v", err)
	}
	if err := Validate(schema, rows, true); err != nil {
		t.Fatalf("separate output budget: %v", err)
	}
	if err := Validate(branch, rows, false); err != nil {
		t.Fatalf("fresh validation inherited a budget: %v", err)
	}
}

func TestValidationDistinguishesMismatchFromInvalidSchema(t *testing.T) {
	for _, keyword := range []string{"anyOf", "oneOf"} {
		branches := []any{true, Object{"$ref": "#/missing"}}
		if err := Validate(Object{keyword: branches}, 1, false); !errors.Is(err, errInvalid) {
			t.Fatalf("%s hid an invalid reference: %v", keyword, err)
		}
		branches[1] = Object{"type": "string"}
		if err := Validate(Object{keyword: branches}, 1, false); err != nil {
			t.Fatalf("%s rejected a valid alternative: %v", keyword, err)
		}
	}
}

func TestReferenceTokensKeepEmptyKeys(t *testing.T) {
	for _, ref := range []string{"#/", "#/%7E1/", "#/~0/0/"} {
		schema := Object{
			"$ref": ref,
			"":     true,
			"/":    Object{"": true},
			"~":    []any{Object{"": true}},
		}
		if err := Validate(schema, 1, false); err != nil {
			t.Fatalf("%s: %v", ref, err)
		}
	}
	if err := Validate(Object{"$ref": "#", "": true}, 1, false); !errors.Is(err, errInvalid) {
		t.Fatalf("recursive root reference did not stop at the depth bound: %v", err)
	}
}

func BenchmarkValidateBasket(b *testing.B) {
	line := Object{
		"type": "object", "required": []string{"sku", "quantity"},
		"properties": Object{
			"sku":      Object{"type": "string", "pattern": "^[a-z]+$"},
			"quantity": Object{"type": "integer", "minimum": 1},
		},
	}
	schema := Object{"type": "array", "items": Object{"$ref": "#/$defs/line"}, "$defs": Object{"line": line}}
	basket := make([]any, 32)
	for i := range basket {
		basket[i] = Object{"sku": "sourdough", "quantity": 2}
	}
	b.ReportAllocs()
	for b.Loop() {
		if err := Validate(schema, basket, false); err != nil {
			b.Fatal(err)
		}
	}
}

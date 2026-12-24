// Package payments provides opt-in, merchant-controlled experimental payment adapters.
package payments

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

const MaxMinor int64 = 9007199254740991

type object = map[string]any
type MoneyFormat struct {
	Code     string `json:"code"`
	Decimals int    `json:"decimals"`
	Network  string `json:"network,omitempty"`
}
type Money struct {
	Minor  int64       `json:"minor"`
	Format MoneyFormat `json:"format"`
}

var codePattern = regexp.MustCompile("^[A-Z][A-Z0-9]{1,15}$")
var netPattern = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9:._-]*$")
var decimalPattern = regexp.MustCompile(`^([0-9]+)(?:\.([0-9]+))?$`)

// NewMoneyFormat validates the host's currency scale. Pass an empty network for fiat.
func NewMoneyFormat(code string, decimals int, network string) (MoneyFormat, error) {
	if !codePattern.MatchString(code) || decimals < 0 || decimals > 18 || network != "" && !netPattern.MatchString(network) {
		return MoneyFormat{}, errors.New("invalid money format")
	}
	return MoneyFormat{code, decimals, network}, nil
}
func (f *MoneyFormat) UnmarshalJSON(data []byte) error {
	var raw struct {
		Code     string
		Decimals *int
		Network  *string
	}
	if err := json.Unmarshal(data, &raw); err != nil || raw.Decimals == nil || raw.Network != nil && *raw.Network == "" {
		return errors.New("invalid money format")
	}
	n := ""
	if raw.Network != nil {
		n = *raw.Network
	}
	v, e := NewMoneyFormat(raw.Code, *raw.Decimals, n)
	if e == nil {
		*f = v
	}
	return e
}
func NewMoney(minor int64, format MoneyFormat) (Money, error) {
	if minor < 0 || minor > MaxMinor {
		return Money{}, errors.New("expected nonnegative safe integer minor units")
	}
	if _, e := NewMoneyFormat(format.Code, format.Decimals, format.Network); e != nil {
		return Money{}, e
	}
	return Money{minor, format}, nil
}
func (m *Money) UnmarshalJSON(data []byte) error {
	var raw struct {
		Minor  *int64
		Format MoneyFormat
	}
	if err := json.Unmarshal(data, &raw); err != nil || raw.Minor == nil {
		return errors.New("invalid money value")
	}
	v, e := NewMoney(*raw.Minor, raw.Format)
	if e == nil {
		*m = v
	}
	return e
}
func decode(v, out any) error {
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	return json.Unmarshal(b, out)
}
func AssertMoney(v any, allowZero bool, maxMinor *int64) (Money, error) {
	m, ok := v.(Money)
	if !ok {
		if err := decode(v, &m); err != nil {
			return Money{}, err
		}
	}
	if !allowZero && m.Minor == 0 {
		return Money{}, errors.New("Amount must be greater than zero")
	}
	if maxMinor != nil && m.Minor > *maxMinor {
		return Money{}, errors.New("amount exceeds maximum")
	}
	return NewMoney(m.Minor, m.Format)
}
func AddMoney(a, b Money) (Money, error) {
	if a.Format != b.Format {
		return Money{}, errors.New("currencies must match exactly")
	}
	if _, e := NewMoney(a.Minor, a.Format); e != nil {
		return Money{}, e
	}
	if _, e := NewMoney(b.Minor, b.Format); e != nil {
		return Money{}, e
	}
	return NewMoney(a.Minor+b.Minor, a.Format)
}
func ParseMoney(s string, f MoneyFormat) (Money, error) {
	if _, err := NewMoney(0, f); err != nil {
		return Money{}, err
	}
	parts := decimalPattern.FindStringSubmatch(strings.TrimSpace(s))
	if parts == nil || len(parts[2]) > f.Decimals {
		return Money{}, errors.New("negative, malformed or excessive decimal precision")
	}
	n, e := strconv.ParseInt(parts[1]+parts[2]+strings.Repeat("0", f.Decimals-len(parts[2])), 10, 64)
	if e != nil {
		return Money{}, e
	}
	return NewMoney(n, f)
}
func FormatMoney(m Money) string {
	if _, e := NewMoney(m.Minor, m.Format); e != nil {
		return ""
	}
	n := m.Format.Decimals
	s := fmt.Sprintf("%0*d", n+1, m.Minor)
	if n > 0 {
		s = s[:len(s)-n] + "." + s[len(s)-n:]
	}
	s += " " + m.Format.Code
	if m.Format.Network != "" {
		s += " (" + m.Format.Network + ")"
	}
	return s
}
func MoneyToJSON(m Money) map[string]any {
	out := object{"minor": m.Minor, "code": m.Format.Code, "decimals": m.Format.Decimals}
	if m.Format.Network != "" {
		out["network"] = m.Format.Network
	}
	return out
}
func SpendingActions() []string         { return []string{"authorize", "pay", "capture", "refund"} }
func PaymentScope(action string) string { return "payments:" + action }
func ActionsFromScopes(scopes []string) []string {
	out := []string{}
	for _, action := range []string{"authorize", "cancel", "capture", "pay", "quote", "read", "refund"} {
		if slices.Contains(scopes, PaymentScope(action)) || action == "quote" && slices.Contains(scopes, "payments:read") {
			out = append(out, action)
		}
	}
	return out
}
func RequirePaymentScope(scopes []string, action string) error {
	if slices.Contains(ActionsFromScopes(scopes), action) {
		return nil
	}
	return fmt.Errorf("Missing scope %s (a %s grant does not follow from any other)", PaymentScope(action), action)
}

type Item struct {
	ID       string `json:"id"`
	Quantity int    `json:"quantity"`
	Unit     Money  `json:"unit"`
}
type Terms struct {
	Merchant  string            `json:"merchant"`
	Action    string            `json:"action"`
	Items     []Item            `json:"items"`
	Total     Money             `json:"total"`
	Currency  string            `json:"currency"`
	ExpiresAt string            `json:"expiresAt,omitempty"`
	Method    string            `json:"method,omitempty"`
	Metadata  map[string]string `json:"metadata,omitempty"`
}

func optional(s string) any {
	if s == "" {
		return nil
	}
	return s
}
func digest(v any) (string, error) {
	raw, e := jsonwire.Stable(v)
	if e != nil {
		return "", e
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte(raw))), nil
}

// TermsFingerprint binds approval to the merchant, action, items, method and total.
func TermsFingerprint(t Terms) (string, error) {
	total, e := AssertMoney(t.Total, false, nil)
	if e != nil {
		return "", e
	}
	items := make([]object, len(t.Items))
	for i, x := range t.Items {
		unit, e := AssertMoney(x.Unit, false, nil)
		if e != nil {
			return "", e
		}
		items[i] = object{"id": x.ID, "quantity": x.Quantity, "unit": MoneyToJSON(unit)}
	}
	meta := t.Metadata
	if meta == nil {
		meta = map[string]string{}
	}
	return digest(object{"merchant": t.Merchant, "action": t.Action, "items": items, "total": MoneyToJSON(total), "currency": t.Currency, "expiresAt": optional(t.ExpiresAt), "method": optional(t.Method), "metadata": meta})
}

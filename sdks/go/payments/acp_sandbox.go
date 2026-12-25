package payments

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"maps"
	"strconv"
	"sync"
)

type SandboxACPProduct struct {
	Name  string
	Price Money
}
type SandboxACPOptions struct {
	Name, Currency, TokenSecret string
	Catalog                     map[string]SandboxACPProduct
	Shipping                    *Money
	SignCheckout                func(context.Context, map[string]any) (string, error)
}
type SandboxACPMerchant struct {
	ACPMerchantHost
	mu     sync.Mutex
	tokens map[string][2]string
	orders map[string]object
}

// IssueToken mints a one-use test credential. An empty session ID leaves the
// token scoped only to the principal. Tokens never work at a real processor.
func (m *SandboxACPMerchant) IssueToken(principalID, sessionID string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := "spt_sbx_" + rand.Text()
	m.tokens[key] = [2]string{principalID, sessionID}
	return key
}
func (m *SandboxACPMerchant) validate(t ACPTokenInput) error {
	pair, ok := m.tokens[t.Token]
	if !ok || pair[0] != t.PrincipalID || pair[1] != "" && pair[1] != t.Session["id"] || t.HandlerID != "sandbox_token" {
		return errors.New("invalid sandbox token")
	}
	return nil
}

func NewSandboxACPMerchant(o SandboxACPOptions) (*SandboxACPMerchant, error) {
	if !sandboxEnabled() {
		return nil, errors.New("sandbox ACP requires an isolated test environment with AGENTGATE_ALLOW_SANDBOX=1")
	}
	currency := first(o.Currency, "USD")
	format, e := commerceFormat(currency)
	if e != nil || format.Code != currency {
		return nil, errors.New("unsupported sandbox currency")
	}
	valid := func(m Money) bool { _, err := AssertMoney(m, true, nil); return err == nil && m.Format == format }
	catalog := maps.Clone(o.Catalog)
	for _, v := range catalog {
		if !valid(v.Price) {
			return nil, errors.New("inconsistent catalog currency")
		}
	}
	var ship int64
	if o.Shipping != nil {
		if !valid(*o.Shipping) {
			return nil, errors.New("inconsistent shipping currency")
		}
		ship = o.Shipping.Minor
	}
	m := &SandboxACPMerchant{tokens: map[string][2]string{}, orders: map[string]object{}}
	m.Name, m.Currency, m.SignCheckout = first(o.Name, "AgentGate Sandbox Merchant"), currency, o.SignCheckout
	m.LineItems = func(ctx context.Context, items []ACPItem) ([]ACPPricedItem, error) {
		out := make([]ACPPricedItem, 0, len(items))
		for _, i := range items {
			p, ok := catalog[i.ID]
			if !ok {
				return nil, errors.New("item not in catalog")
			}
			out = append(out, ACPPricedItem{i, p.Name, p.Price.Minor})
		}
		return out, nil
	}
	m.Totals = func(ctx context.Context, lines []ACPPricedItem) (ACPTotals, error) {
		var n int64
		for _, l := range lines {
			n += l.UnitAmount * int64(l.Quantity)
		}
		return ACPTotals{Currency: currency, Subtotal: n, Shipping: ship, Total: n + ship}, nil
	}
	m.Handlers = func() []object {
		return []object{{"id": "sandbox_token", "name": "dev.agentgate.sandbox.token", "version": ACPSnapshot,
			"spec": "https://agentgate.dev/specs/sandbox-token", "requires_delegate_payment": false, "requires_pci_compliance": false, "psp": "agentgate-sandbox",
			"config_schema": "https://agentgate.dev/schemas/sandbox-config.json", "instrument_schemas": []string{"https://agentgate.dev/schemas/sandbox-instrument.json"},
			"config": object{"mode": "test"}}}
	}
	m.FulfillmentOptions = func() []object {
		return []object{{"type": "digital", "id": "digital", "title": "Digital delivery", "totals": []object{acpLine("fulfillment", "Digital delivery", 0)}}}
	}
	m.ValidateToken = func(ctx context.Context, t ACPTokenInput) error {
		m.mu.Lock()
		defer m.mu.Unlock()
		return m.validate(t)
	}
	m.RedeemToken = func(ctx context.Context, t ACPTokenInput) (string, error) {
		m.mu.Lock()
		defer m.mu.Unlock()
		if e := m.validate(t); e != nil {
			return "", e
		}
		delete(m.tokens, t.Token)
		return "tok_ref_" + rand.Text(), nil
	}
	m.CreateOrder = func(ctx context.Context, in ACPOrderInput) (object, error) {
		m.mu.Lock()
		defer m.mu.Unlock()
		for _, old := range m.orders {
			if old["checkout_session_id"] == in.Session["id"] {
				var v object
				err := decode(old, &v)
				return v, err
			}
		}
		n := len(m.orders) + 1
		id := fmt.Sprintf("ord_%d", n)
		var lines []ACPPricedItem
		if e := decode(in.Session["line_items"], &lines); e != nil {
			return nil, e
		}
		rows := []object{}
		for _, l := range lines {
			rows = append(rows, object{"id": l.ID, "title": first(l.Name, l.ID), "quantity": object{"ordered": l.Quantity, "current": l.Quantity}})
		}
		order := object{"id": id, "checkout_session_id": in.Session["id"], "permalink_url": "https://sandbox.example/orders/" + id, "order_number": strconv.Itoa(1000 + n),
			"status": "confirmed", "line_items": rows, "totals": in.Session["totals"]}
		var v object
		if e := decode(order, &v); e != nil {
			return nil, e
		}
		m.orders[id] = v
		return order, nil
	}
	m.GetOrder = func(ctx context.Context, id string) (object, error) {
		m.mu.Lock()
		defer m.mu.Unlock()
		var v object
		err := decode(m.orders[id], &v)
		return v, err
	}
	return m, nil
}

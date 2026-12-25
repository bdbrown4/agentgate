package payments

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

// PriceError is safe to display to a shopper (e.g. an unavailable item).
// Other errors from a merchant's resolver become a generic server error.
type PriceError string

func (e PriceError) Error() string { return string(e) }

type PriceResolver interface {
	// Price returns the exact total for quantity, in minor units. This
	// simple surface requires Price(item, 1) * quantity, without discounts.
	Price(ctx context.Context, item string, quantity int) (Money, error)
	Revision(context.Context) (string, error)
}
type staticPrice struct {
	items    map[string]Money
	revision string
}

func CatalogPrice(items map[string]Money, revision string) PriceResolver {
	return staticPrice{maps.Clone(items), first(revision, "1")}
}
func (s staticPrice) Price(ctx context.Context, item string, n int) (Money, error) {
	unit, ok := s.items[item]
	if !ok {
		return Money{}, PriceError("Unknown item")
	}
	if n < 0 || unit.Minor < 0 || n > 0 && unit.Minor > MaxMinor/int64(n) {
		return Money{}, errors.New("invalid price")
	}
	return NewMoney(unit.Minor*int64(n), unit.Format)
}
func (s staticPrice) Revision(context.Context) (string, error) { return s.revision, nil }

type PaymentsSurface struct {
	Engine     *PaymentsEngine
	Price      PriceResolver
	Merchant   string
	MCPTool    string
	DisableMCP bool
}
type Quote struct {
	Unit     Money  `json:"unit"`
	Total    Money  `json:"total"`
	Revision string `json:"revision"`
}

func (s *PaymentsSurface) Quote(ctx context.Context, item string, n int) (quote Quote, err error) {
	defer func() {
		if recover() != nil {
			quote, err = Quote{}, errors.New("price resolver panicked")
		}
	}()
	if n < 1 || n > 1000 {
		return Quote{}, PriceError("quantity must be an integer 1-1000")
	}
	unit, e := s.Price.Price(ctx, item, 1)
	if e != nil {
		return Quote{}, e
	}
	total, e := s.Price.Price(ctx, item, n)
	if e != nil {
		return Quote{}, e
	}
	if _, e = AssertMoney(unit, true, nil); e != nil {
		return Quote{}, e
	}
	if _, e = AssertMoney(total, true, nil); e != nil {
		return Quote{}, e
	}
	if total.Format != unit.Format || unit.Minor > MaxMinor/int64(n) || total.Minor != unit.Minor*int64(n) {
		return Quote{}, PriceError("price resolver returned a total that is not unit x quantity (no rounding allowed)")
	}
	rev, e := s.Price.Revision(ctx)
	return Quote{Unit: unit, Total: total, Revision: rev}, e
}
func jsonResponse(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func bad(w http.ResponseWriter, status int, reason string) {
	jsonResponse(w, status, object{"error": reason})
}

func priceProblem(w http.ResponseWriter, err error) {
	var problem PriceError
	if errors.As(err, &problem) {
		bad(w, 400, problem.Error())
		return
	}
	log.Print("agentgate: payment price resolver failed")
	bad(w, 500, "Internal error")
}
func visibleReceipt(r object) object { v := maps.Clone(r); delete(v, "principalId"); return v }
func publicOutcome(v object) object {
	out := maps.Clone(v)
	if r := asObject(out["receipt"]); r != nil {
		out["receipt"] = visibleReceipt(r)
	}
	return out
}
func mcpError(s string) object {
	return object{"content": []object{{"type": "text", "text": s}}, "isError": true}
}
func present(out object) (object, error) {
	switch out["result"] {
	case "paid", "already-paid":
		r := visibleReceipt(asObject(out["receipt"]))
		m, e := AssertMoney(r["total"], false, nil)
		if e != nil {
			return nil, e
		}
		verb := "Paid"
		if out["result"] == "already-paid" {
			verb = "Already paid"
		}
		line := fmt.Sprintf("%s: %s to %s. Receipt %s.", verb, FormatMoney(m), r["payee"], r["supportReference"])
		return object{"content": []object{{"type": "text", "text": line}}, "_meta": object{"org.paymentauth/receipt": r}}, nil
	case "needs-approval":
		return mcpError(fmt.Sprintf("Approval required: %s (then retry with the same idempotencyKey). Fingerprint %.16s.", out["approvalUrl"], out["fingerprint"])), nil
	case "needs-reconcile":
		return mcpError(fmt.Sprintf("Outcome unknown for %s: reconcile before paying again.", out["operationId"])), nil
	case "declined":
		return mcpError("Not paid: " + asString(out["note"])), nil
	default:
		return mcpError("Payment failed: " + asString(out["note"])), nil
	}
}
func (s *PaymentsSurface) input(ctx context.Context, who ag.Principal, args object, mcp bool) (PayInput, error) {
	item, key := asString(args["item"]), asString(args["idempotencyKey"])
	if strings.TrimSpace(item) == "" || strings.TrimSpace(key) == "" {
		return PayInput{}, PriceError("item and idempotencyKey are required")
	}
	if !validPaymentKey(key) {
		return PayInput{}, PriceError("idempotencyKey must be at most 255 characters")
	}
	method := ""
	if _, ok := args["method"]; ok && !mcp {
		method = asString(args["method"])
		if strings.TrimSpace(method) == "" {
			return PayInput{}, PriceError("Invalid payment method")
		}
		if _, e := s.Engine.Method(method); e != nil {
			return PayInput{}, PriceError("Invalid payment method")
		}
	}
	n := 1
	if args["quantity"] != nil {
		f, ok := args["quantity"].(float64)
		if !ok || f < 1 || f > 1000 || float64(int(f)) != f {
			return PayInput{}, PriceError("quantity must be an integer 1-1000")
		}
		n = int(f)
	}
	q, e := s.Quote(ctx, item, n)
	if e != nil {
		return PayInput{}, e
	}
	if _, e = AssertMoney(q.Total, false, nil); e != nil {
		return PayInput{}, e
	}
	in := PayInput{Principal: who, Action: "checkout:pay", Merchant: s.Merchant, Items: []Item{{ID: item, Quantity: n, Unit: q.Unit}}, Total: q.Total, IdempotencyKey: key, Method: method, Tool: "payments__pay"}
	if mcp {
		in.Tool = first(s.MCPTool, in.Tool)
	} else {
		in.Description = fmt.Sprintf("%d x %s", n, item)
	}
	return in, nil
}

// MountPayments adds authenticated routes and an optional scoped MCP tool before the gateway starts.
func MountPayments(g *ag.Gateway, options PaymentsSurface) (*PaymentsSurface, error) {
	s := &options
	if s.Engine == nil || s.Price == nil || s.Merchant == "" {
		return nil, errors.New("payment engine, price resolver and merchant required")
	}
	type endpoint func(http.ResponseWriter, *http.Request, ag.Principal, object)
	route := func(method, path, action string, handler endpoint) error {
		return g.Route(method, "/payments/"+path, true, func(w http.ResponseWriter, r *http.Request, who ag.Principal) {
			if e := RequirePaymentScope(who.Scopes, action); e != nil {
				bad(w, 403, e.Error())
				return
			}
			var body object
			if method == "POST" {
				data, e := io.ReadAll(r.Body)
				if e == nil {
					body, e = jsonwire.StrictObject(data)
				}
				if e != nil {
					bad(w, 400, "Expected a JSON body")
					return
				}
			}
			handler(w, r, who, body)
		})
	}
	if e := route("GET", "quote", "quote", func(w http.ResponseWriter, r *http.Request, _ ag.Principal, _ object) {
		query, err := url.ParseQuery(strings.ReplaceAll(r.URL.RawQuery, ";", "%3B"))
		if err != nil {
			bad(w, 400, "invalid_request")
			return
		}
		item := query.Get("item")
		if item == "" {
			bad(w, 400, "item is required")
			return
		}
		n := 1
		if query.Has("quantity") {
			n, _ = strconv.Atoi(query.Get("quantity"))
		}
		q, e := s.Quote(r.Context(), item, n)
		if e != nil {
			priceProblem(w, e)
			return
		}
		jsonResponse(w, 200, object{"item": item, "quantity": n, "unit": q.Unit, "total": q.Total, "revision": q.Revision, "action": "preview"})
	}); e != nil {
		return nil, e
	}
	if e := route("POST", "pay", "pay", func(w http.ResponseWriter, r *http.Request, who ag.Principal, body object) {
		in, e := s.input(r.Context(), who, body, false)
		if e != nil {
			priceProblem(w, e)
			return
		}
		out, e := s.Engine.Pay(r.Context(), in)
		if e != nil {
			bad(w, 500, "Internal error")
			return
		}
		status := 502
		switch out["result"] {
		case "paid", "already-paid":
			status = 200
		case "needs-approval":
			status = 202
		case "needs-reconcile":
			status = 409
		case "declined":
			status = 403
		}
		g.Emit(object{"type": "tool_call", "tool": "payments__pay", "agent": who.Name, "ok": status == 200})
		jsonResponse(w, status, publicOutcome(out))
	}); e != nil {
		return nil, e
	}
	if e := route("GET", "receipts/*", "read", func(w http.ResponseWriter, r *http.Request, who ag.Principal, _ object) {
		id := strings.TrimLeft(strings.TrimPrefix(r.URL.Path, g.Path("/payments/receipts/")), "/")
		if id == "" {
			bad(w, 400, "operationId is required")
			return
		}
		row, e := s.Engine.Journal.Get(r.Context(), id, nil)
		if e != nil {
			bad(w, 500, "Internal error")
			return
		}
		receipt, e := s.Engine.Receipt(r.Context(), id)
		if e != nil {
			bad(w, 500, "Internal error")
			return
		}
		if str := first(asString(row["principalId"]), asString(receipt["principalId"])); str == "" || str != who.ID {
			bad(w, 403, "This receipt belongs to another user")
			return
		}
		if receipt == nil {
			bad(w, 404, "No receipt for that operation")
			return
		}
		jsonResponse(w, 200, visibleReceipt(receipt))
	}); e != nil {
		return nil, e
	}
	if e := route("POST", "reconcile", "read", func(w http.ResponseWriter, r *http.Request, who ag.Principal, body object) {
		id := asString(body["operationId"])
		if strings.TrimSpace(id) == "" {
			bad(w, 400, "operationId is required")
			return
		}
		row, e := s.Engine.Journal.Get(r.Context(), id, nil)
		if e != nil {
			bad(w, 500, "Internal error")
			return
		}
		if row == nil {
			bad(w, 404, "Unknown operation")
			return
		}
		if row["principalId"] != who.ID {
			bad(w, 403, "This operation belongs to another user")
			return
		}
		out, e := s.Engine.Reconcile(r.Context(), id)
		if e != nil {
			bad(w, 500, "Internal error")
			return
		}
		status := 200
		if out["result"] == "still-unknown" {
			status = 202
		}
		jsonResponse(w, status, publicOutcome(out))
	}); e != nil {
		return nil, e
	}
	if !s.DisableMCP {
		err := g.Tool(ag.Tool{Name: first(s.MCPTool, "payments__pay"), Scopes: []string{"payments:pay"},
			Description: "Pay for one item through the gateway payment engine (same policy, approval, budget and journal as the HTTP endpoint).",
			InputSchema: object{"type": "object", "properties": object{"item": object{"type": "string"}, "quantity": object{"type": "number"}, "idempotencyKey": object{"type": "string", "maxLength": 255}}, "required": []string{"item", "idempotencyKey"}},
			Handle: func(c *ag.Call, b object) (object, error) {
				if e := RequirePaymentScope(c.Principal.Scopes, "pay"); e != nil {
					return mcpError(e.Error()), nil
				}
				in, e := s.input(c, c.Principal, b, true)
				if e != nil {
					return nil, e
				}
				out, e := s.Engine.Pay(c, in)
				if e != nil {
					return nil, e
				}
				return present(out)
			}})
		if err != nil {
			return nil, err
		}
	}
	return s, nil
}

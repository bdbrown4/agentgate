package gateway

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
)

// UCPRequest carries detached wire evidence. Authorize must verify ownership of
// every referenced resource, including cart_id on conversion.
type UCPRequest struct {
	Operation, Platform, Transport, Method, URL string
	Headers                                     http.Header
	RawBody                                     []byte
	Body                                        Object
	ID, IdempotencyKey, Principal               string
	ApprovedCheckout                            Object
}

func (r *UCPRequest) snapshot() *UCPRequest {
	v := *r
	v.Headers = r.Headers.Clone()
	v.RawBody = bytes.Clone(r.RawBody)
	v.Body = clone(r.Body)
	v.ApprovedCheckout = clone(r.ApprovedCheckout)
	return &v
}

type UCPHandler func(context.Context, *UCPRequest) (Object, error)
type UCPResource struct{ Create, Get, Update, Complete, Cancel UCPHandler }

// UCPCommerce callbacks own resource decisions, durable idempotency and the final atomic check.
type UCPCommerce struct {
	Authorize             func(context.Context, *UCPRequest) (string, error)
	ExecuteOnce           func(context.Context, Object, func() (Object, error)) (Object, error)
	ApproveCompletion     func(context.Context, *UCPRequest, Object) (bool, error)
	Cart, Checkout, Order *UCPResource
}

func (g *UCPGateway) prepareCommerce(c UCPCommerce) error {
	if c.Authorize == nil || (c.Cart != nil || c.Checkout != nil) && c.ExecuteOnce == nil || c.Checkout != nil && c.ApproveCompletion == nil {
		return errUCPConfig
	}
	g.merchant = c
	g.callbacks = map[string]UCPHandler{}
	g.handoff = c.Cart != nil && c.Cart.Get == nil && c.Cart.Cancel == nil && c.Cart.Update == nil
	for name, r := range map[string]*UCPResource{"cart": c.Cart, "checkout": c.Checkout, "order": c.Order} {
		if r == nil {
			continue
		}
		if name != "order" {
			g.callbacks["create_"+name] = r.Create
		}
		if name == "cart" && g.handoff {
			continue
		}
		g.callbacks["get_"+name] = r.Get
		if name != "order" {
			g.callbacks["update_"+name] = r.Update
			g.callbacks["cancel_"+name] = r.Cancel
		}
		if name == "checkout" {
			g.callbacks["complete_checkout"] = r.Complete
		}
	}
	if len(g.callbacks) == 0 {
		return errUCPConfig
	}
	for _, fn := range g.callbacks {
		if fn == nil {
			return errUCPConfig
		}
	}
	return nil
}

var privateUCP = asStrings(ucpSchema["privateFields"])
var ucpURLField = regexp.MustCompile(`(?i:(^|[_-])url)$|(URL|Url)$`)

func ucpPublic(v any, card bool, depth int) bool {
	if depth > 48 {
		return false
	}
	for _, item := range list(v) {
		if !ucpPublic(item, card, depth+1) {
			return false
		}
	}
	for k, val := range obj(v) {
		key := strings.Map(func(r rune) rune {
			if unicode.IsSpace(r) || strings.ContainsRune("._-", r) {
				return -1
			}
			return unicode.ToLower(r)
		}, k)
		// The top-level handoff is checked against the configured origin below.
		handoff := k == "continue_url" && depth == 0
		if slices.Contains(privateUCP, key) || key == "number" && (card || obj(v)["type"] == "card") || ucpURLField.MatchString(k) && !handoff && !ucpHTTPS(val, "") ||
			!ucpPublic(val, key == "card" || key == "creditcard", depth+1) {
			return false
		}
	}
	return true
}
func (g *UCPGateway) checkMerchant(res, schema Object, r *UCPRequest, allowed map[string]bool) (Object, error) {
	v := clone(res)
	if v == nil || Validate(schema, v, false) != nil || r.ID != "" && r.ID != v["id"] || !ucpPublic(v, false, 0) {
		return nil, errMerchant
	}
	for _, item := range list(obj(v["payment"])["instruments"]) {
		if !allowed[str(obj(item)["handler_id"])] {
			return nil, errMerchant
		}
	}
	if link := str(v["continue_url"]); has(v, "continue_url") {
		// ucpSite limits HTTP to loopback. This exception applies only to
		// a top-level continuation on that exact configured origin.
		uri := ucpURL(link)
		if uri == nil {
			return nil, errMerchant
		}
		dest := origin(uri.Scheme + "://" + uri.Host)
		if dest == nil || dest.String() != g.site {
			return nil, errMerchant
		}
	}
	ids := map[string]bool{}
	for _, item := range list(v["line_items"]) {
		row := obj(item)
		id := str(row["id"])
		if ids[id] {
			return nil, errMerchant
		}
		ids[id] = true
		if q := obj(row["quantity"]); q != nil {
			n, _ := numeric(q["total"])
			k, _ := numeric(q["fulfilled"])
			status := "processing"
			switch {
			case n == 0:
				status = "removed"
			case k == n:
				status = "fulfilled"
			case k > 0:
				status = "partial"
			}
			if k > n || status != row["status"] {
				return nil, errMerchant
			}
		}
	}
	totals := 0
	for _, entry := range list(v["totals"]) {
		t := obj(entry)
		if t["type"] == "total" {
			n, _ := numeric(t["amount"])
			if n < 0 {
				return nil, errMerchant
			}
			totals++
		}
	}
	status := str(v["status"])
	if totals != 1 || status == "requires_escalation" && str(v["continue_url"]) == "" || (status == "completed") != has(v, "order") ||
		r.Operation == "cancel_checkout" && status != "canceled" ||
		r.Operation == "complete_checkout" && !slices.Contains([]string{"completed", "complete_in_progress", "requires_escalation"}, status) ||
		(r.Operation == "create_checkout" || r.Operation == "update_checkout") && slices.Contains([]string{"completed", "complete_in_progress", "canceled"}, status) ||
		slices.Contains([]string{"ready_for_complete", "completed", "canceled"}, status) && len(obj(v["actions"])) > 0 {
		return nil, errMerchant
	}
	return v, nil
}

func (g *UCPGateway) runCommerce(ctx context.Context, op ucpOperation, request *UCPRequest, allowed map[string]bool) (Object, error) {
	action, _, _ := strings.Cut(op.name, "_")
	body := clone(request.Body)
	if action == "complete" {
		delete(body, "cart_id")
	}
	if _, ok := body["cart_id"].(string); ok && action == "create" {
		for _, key := range []string{"line_items", "context", "buyer"} {
			delete(body, key)
		}
	}
	if op.schema != nil && Validate(op.schema, body, false) != nil || op.schema == nil && len(body) != 0 {
		return nil, &UCPError{400, "invalid_request", "Invalid UCP commerce request."}
	}
	request.Body = body
	decision := request.snapshot()
	user, e := g.merchant.Authorize(ctx, decision)
	if e != nil {
		return nil, e
	}
	if strings.TrimSpace(user) == "" || !reflect.DeepEqual(decision, request) {
		return nil, &UCPError{403, "forbidden", "UCP operation not authorized."}
	}
	request.Principal = user
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	resource := op.resource
	if g.handoff && resource == "cart" {
		resource = "handoff"
	}
	schema := obj(obj(ucpSchema["outputs"])[resource])
	call := func(r *UCPRequest) (Object, error) {
		v, e := g.callbacks[r.Operation](ctx, r.snapshot())
		if e != nil {
			return nil, e
		}
		return g.checkMerchant(v, schema, r, allowed)
	}
	if action == "get" {
		return call(request)
	}
	key := Object{"principal": user, "platform": request.Platform, "idempotencyKey": request.IdempotencyKey, "operation": op.name, "body": body}
	put(key, "id", request.ID)
	digest, e := HashArguments(key)
	if e != nil {
		return nil, e
	}
	delete(key, "body")
	key["fingerprint"] = digest
	write := func() (Object, error) {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		mutation := request.snapshot()
		if action == "complete" {
			read := request.snapshot()
			read.Operation = "get_checkout"
			read.Body = Object{}
			read.IdempotencyKey = ""
			current, e := call(read)
			if e != nil {
				return nil, e
			}
			var until time.Time
			if val := str(current["expires_at"]); val != "" {
				until, e = time.Parse(time.RFC3339Nano, strings.ToUpper(val))
				if e != nil || until.IsZero() {
					return nil, errMerchant
				}
			}
			expired := func() bool { return !until.IsZero() && !time.Now().Before(until) }
			if current["status"] != "ready_for_complete" || expired() {
				return nil, &UCPError{409, "checkout_not_ready", "Checkout is not ready for completion."}
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			check, terms := request.snapshot(), clone(current)
			approved, e := g.merchant.ApproveCompletion(ctx, check, terms)
			if e != nil {
				return nil, e
			}
			if !approved || !reflect.DeepEqual(check, request) || !reflect.DeepEqual(terms, current) || expired() {
				return nil, &UCPError{403, "approval_required", "Buyer approval required."}
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			mutation.ApprovedCheckout = current
		}
		return call(mutation)
	}
	// The callback is scoped to this journal invocation. Concurrent retries
	// share the first execution and receive separate response objects.
	var closed atomic.Bool
	once := sync.OnceValues(write)
	run := func() (Object, error) {
		if closed.Load() {
			return nil, errors.New("UCP journal invocation closed")
		}
		result, e := once()
		if e != nil {
			return nil, e
		}
		return clone(result), nil
	}
	result, e := func() (Object, error) {
		defer closed.Store(true)
		return g.merchant.ExecuteOnce(ctx, key, run)
	}()
	if e != nil {
		return nil, e
	}
	return g.checkMerchant(result, schema, request, allowed)
}

package payments

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"maps"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

// MPPDelivery carries one stable host idempotency key for every retry.
type MPPDelivery struct {
	FulfillmentID      string
	Challenge, Receipt map[string]any
	Claim              string
	Recovered          bool
}
type MPPTool struct {
	Name, Description string
	InputSchema       map[string]any
	// TimeoutMS bounds the RPC wait. Accepted payments and their delivery
	// records survive an expired caller timeout.
	TimeoutMS int
	Deliver   func(context.Context, map[string]any, MPPDelivery) (map[string]any, error)
}
type MPPResource struct {
	MPP                       *MPP
	Path, Method, Description string
	Price                     Money
	// Nil applies gateway authentication. Set true to require a signed-in
	// principal, false for a public resource paid with the credential alone.
	Auth              *bool
	Request           func(*http.Request) (map[string]any, error)
	Deliver           func(*http.Request, MPPDelivery) (*http.Response, error)
	OnDeliveryFailure func(error, MPPDelivery) string
	MCPTool           *MPPTool
}

const refundDetail = "Payment accepted but delivery failed. It is under refund review - do not pay again."
const failedDetail = "Payment accepted but delivery failed. Retry with the same credential - no second charge."

var mppProblems = map[string][2]string{
	"payment_required":    {"payment-required", "Payment is required for this resource. Retry with an MPP credential."},
	"malformed":           {"malformed-credential", "The credential is malformed. Retry with a valid MPP credential."},
	"invalid_challenge":   {"invalid-challenge", "The challenge is not valid here. Retry with the challenge this resource issued."},
	"request_mismatch":    {"verification-failed", "The credential was issued for a different request. Retry with a credential for this exact request."},
	"method_mismatch":     {"verification-failed", "The credential is for another payment method. Retry with a supported method."},
	"unsupported_method":  {"method-unsupported", "The payment method is not supported here. Retry with a supported method."},
	"expired":             {"payment-expired", "The challenge expired. Retry with a fresh challenge."},
	"verification_failed": {"verification-failed", "The payment could not be verified. Retry with a valid credential, or contact the operator with your receipt."},
	"in_progress":         {"payment-required", "The payment is already being processed. Retry with the same credential shortly - you will not be charged twice."},
}

func mppProblem(code string) object {
	problem := mppProblems[code]
	words := strings.Split(problem[0], "-")
	for i, w := range words {
		if len(w) > 0 {
			words[i] = strings.ToUpper(w[:1]) + w[1:]
		}
	}
	return object{"error": code, "type": "https://paymentauth.org/problems/" + problem[0], "title": strings.Join(words, " "), "status": 402, "detail": problem[1]}
}
func asMppError(e error) *MPPError {
	var detail *MPPError
	if errors.As(e, &detail) {
		if _, ok := mppProblems[detail.Code]; ok {
			return detail
		}
	}
	// An unavailable store or provider may already have accepted the proof.
	return mppError("in_progress")
}
func (s MPPResource) bind(request object, p ag.Principal) (object, error) {
	data := object{}
	maps.Copy(data, request)
	delete(data, "agAccount")
	price := s.Price
	f := price.Format
	amount := object{"minor": price.Minor, "currency": f.Code, "decimals": f.Decimals}
	if f.Network != "" {
		amount["network"] = f.Network
	}
	data["amount"] = amount
	if !p.Anonymous && p.ID != "" {
		raw, e := jsonwire.Stable([]string{"subject", p.Tenant, p.ID})
		if e != nil {
			return nil, e
		}
		data["agAccount"] = b64.EncodeToString(mppMAC(raw, s.MPP.opts.ChallengeKey))
	}
	return data, nil
}
func (s MPPResource) label() string { return FormatMoney(s.Price) }
func (s MPPResource) keep(ctx context.Context, v object) func() {
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(max(10*time.Millisecond, s.MPP.Lease()/3))
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				ok, e := s.MPP.Renew(ctx, v)
				if !ok || e != nil {
					return
				}
			}
		}
	}()
	return func() { cancel(); <-done }
}
func (s MPPResource) failed(e error, d MPPDelivery) (status string) {
	if s.OnDeliveryFailure == nil {
		return "failed"
	}
	status = "refund-review"
	defer func() {
		if recover() != nil {
			status = "refund-review"
		}
	}()
	if s.OnDeliveryFailure(e, d) == "failed" {
		return "failed"
	}
	return
}
func invokeDelivery(fn func(MPPDelivery) (object, error), d MPPDelivery) (out object, e error) {
	defer func() {
		if recover() != nil {
			out, e = nil, errors.New("delivery failed")
		}
	}()
	return fn(d)
}

// Keep renewing through body reads and the durable write. Never return a
// stale worker's result after a replacement has won the fulfillment claim.
func (s MPPResource) fulfill(ctx context.Context, v object, fn func(MPPDelivery) (object, error)) (string, object) {
	m := s.MPP
	challenge := asObject(v["challenge"])
	id := asString(challenge["id"])
	if claim := asString(v["claim"]); claim != "" {
		stop := s.keep(ctx, v)
		defer stop()
		d := MPPDelivery{id, maps.Clone(challenge), maps.Clone(asObject(v["receipt"])), claim, v["recovered"] == true}
		data, e := invokeDelivery(fn, d)
		if e != nil {
			state := s.failed(e, d)
			if ok, _ := m.Fail(ctx, v, state); ok {
				return state, nil
			}
		} else if ok, _ := m.Record(ctx, v, data); ok {
			return "delivered", data
		}
	}
	if row, e := m.Outcome(ctx, id); e == nil && row != nil {
		return first(asString(row["status"]), "delivered"), asObject(row["delivered"])
	}
	return "pending", nil
}
func (s MPPResource) challenge(w http.ResponseWriter, request object, header, desc string, err *MPPError) {
	code, r := err.Code, err.Receipt
	body := mppProblem(code)
	w.Header().Set("Access-Control-Expose-Headers", "WWW-Authenticate, Payment-Receipt")
	if r != nil {
		value, _ := EncodeReceipt(r)
		w.Header().Set("Payment-Receipt", value)
		body["receipt"] = r
		if code == "verification_failed" {
			body["detail"] = refundDetail
		}
	}
	if code == "in_progress" {
		w.Header().Set("Retry-After", "1")
	}
	if r == nil && code != "in_progress" {
		c, e := s.MPP.Issue(request, MPPIssueOptions{Description: desc, Header: header})
		if e != nil {
			bad(w, 500, "internal_error")
			return
		}
		raw, _ := SerializeChallenge(c)
		body["challenge"] = raw
		w.Header().Set("WWW-Authenticate", raw)
		if code != "in_progress" && code != "expired" {
			w.Header().Set("Vary", "Authorization, Payment-Authorization")
			body["amount"] = s.Price
			body["method"] = c["method"]
		}
	}
	jsonResponse(w, 402, body)
}

// Match the special-URL query encoding used by browser clients. Preserve
// ordering, duplicates, plus signs and existing percent escapes verbatim.
func paymentQuery(raw string) string {
	if raw == "" {
		return ""
	}
	const digits = "0123456789ABCDEF"
	var b strings.Builder
	b.WriteByte('?')
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c <= 0x20 || c >= 0x7f || strings.IndexByte("\"#<>'", c) >= 0 {
			b.WriteByte('%')
			b.WriteByte(digits[c>>4])
			b.WriteByte(digits[c&15])
		} else {
			b.WriteByte(c)
		}
	}
	return b.String()
}
func paymentRequest(r *http.Request) (object, error) {
	q := paymentQuery(r.URL.RawQuery)
	out := object{"method": r.Method, "path": r.URL.EscapedPath(), "query": q}
	if r.Method != "GET" && r.Method != "HEAD" && r.Body != nil {
		raw, e := io.ReadAll(r.Body)
		r.Body.Close()
		if e != nil {
			return nil, e
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		if len(raw) > 0 {
			out["bodyHash"] = ap2Hash(string(raw))
		}
	}
	return out, nil
}
func (s MPPResource) http(w http.ResponseWriter, r *http.Request, p ag.Principal) {
	if s.Auth != nil && *s.Auth && p.Anonymous {
		w.Header().Set("WWW-Authenticate", "Bearer")
		bad(w, 401, "unauthorized")
		return
	}
	lookup := s.Request
	if lookup == nil {
		lookup = paymentRequest
	}
	query, e := lookup(r)
	if e != nil {
		bad(w, 400, "invalid_request")
		return
	}
	request, e := s.bind(query, p)
	if e != nil {
		bad(w, 400, "invalid_request")
		return
	}
	transport, header := "Authorization", ""
	if pieces := strings.Fields(r.Header.Get("Authorization")); len(pieces) > 1 && strings.EqualFold(pieces[0], "Bearer") {
		transport = paymentHeader
		header = paymentHeader
	}
	desc := first(s.Description, r.Method+" "+r.URL.EscapedPath()+" for "+s.label())
	token := r.Header.Get(transport)
	if token == "" {
		s.challenge(w, request, header, desc, mppError("payment_required"))
		return
	}
	if r.Context().Err() != nil {
		return
	}
	// After dispatch a disconnect must not lose a receipt, stop renewal, or
	// abandon fulfillment. The handler still owns the buffered request.
	r = r.WithContext(context.WithoutCancel(r.Context()))
	v, e := s.MPP.verify(r.Context(), token, request, "", transport)
	if e != nil {
		s.challenge(w, request, header, desc, asMppError(e))
		return
	}
	status, data := s.fulfill(r.Context(), v, func(d MPPDelivery) (object, error) {
		res, e := s.Deliver(r, d)
		if e != nil {
			return nil, e
		}
		if res == nil || res.StatusCode < 200 || res.StatusCode > 599 {
			return nil, errors.New("invalid delivery response")
		}
		body, binary := "", false
		if res.Body != nil {
			defer res.Body.Close()
			buf, e := io.ReadAll(res.Body)
			if e != nil {
				return nil, e
			}
			binary = !utf8.Valid(buf)
			if binary {
				body = base64.StdEncoding.EncodeToString(buf)
			} else {
				body = string(buf)
			}
		}
		headers := object{}
		for name, v := range res.Header {
			key := strings.ToLower(name)
			switch key {
			case "authorization", "set-cookie", "proxy-authorization", "payment-authorization", "connection", "transfer-encoding", "content-length":
				continue
			}
			headers[key] = strings.Join(v, ", ")
		}
		data := object{"status": res.StatusCode, "body": body, "headers": headers}
		if binary {
			data["bodyEncoding"] = "base64"
		}
		return data, nil
	})
	receipt := asObject(v["receipt"])
	encoded, _ := EncodeReceipt(receipt)
	if status == "delivered" {
		for name, value := range asObject(data["headers"]) {
			w.Header().Set(name, asString(value))
		}
	}
	w.Header().Set("Payment-Receipt", encoded)
	w.Header().Set("Cache-Control", "private, no-store")
	switch status {
	case "delivered":
		body := asString(data["body"])
		if data["bodyEncoding"] == "base64" {
			raw, err := base64.StdEncoding.DecodeString(body)
			if err != nil {
				bad(w, 500, "invalid_stored_delivery")
				return
			}
			body = string(raw)
		}
		code, _ := ap2Int(data["status"])
		if code < 200 || code > 599 {
			code = 200
		}
		w.WriteHeader(int(code))
		if code != 204 && code != 205 && code != 304 {
			_, _ = io.WriteString(w, body)
		}
	case "pending":
		w.Header().Set("Retry-After", "1")
		body := mppProblem("in_progress")
		body["receipt"] = receipt
		jsonResponse(w, 402, body)
	case "refund-review":
		jsonResponse(w, 502, object{"error": "refund_review", "detail": refundDetail, "receipt": receipt})
	default:
		jsonResponse(w, 502, object{"error": "delivery_failed", "detail": failedDetail, "receipt": receipt})
	}
}
func (s MPPResource) tool(call *ag.Call, args object) (object, error) {
	tool := s.MCPTool
	if s.Auth != nil && *s.Auth && call.Principal.Anonymous {
		return object{"error": object{"code": -32001, "message": "Authentication required"}}, nil
	}
	encoded, e := jsonwire.Stable(args)
	if e != nil {
		return nil, e
	}
	request, e := s.bind(object{"tool": tool.Name, "argumentsHash": ap2Hash(encoded)}, call.Principal)
	if e != nil {
		return nil, e
	}
	token := asString(call.Meta["org.paymentauth/credential"])
	fault := func(code int, msg string, data object) (object, error) {
		return object{"content": []object{}, "error": object{"code": code, "message": msg, "data": data}}, nil
	}
	if token == "" {
		c, e := s.MPP.Issue(request, MPPIssueOptions{Description: "One-time " + tool.Name + " for " + s.label()})
		if e != nil {
			return nil, e
		}
		raw, _ := SerializeChallenge(c)
		return fault(-32042, "Payment Required", object{"amount": s.Price, "challenge": raw, "method": c["method"]})
	}
	if e := call.Err(); e != nil {
		return nil, e
	}
	ctx := context.WithoutCancel(call.Context)
	v, e := s.MPP.verify(ctx, token, request, "", "Authorization")
	if e != nil {
		problem := asMppError(e)
		data := object{"error": problem.Code, "detail": mppProblems[problem.Code][1]}
		if problem.Receipt != nil {
			data["receipt"] = problem.Receipt
			if problem.Code == "verification_failed" {
				data["detail"] = refundDetail
			}
			return fault(-32043, "Payment verification failed", data)
		}
		if problem.Code == "in_progress" {
			return fault(-32603, "Payment verification pending", data)
		}
		c, e := s.MPP.Issue(request, MPPIssueOptions{})
		if e != nil {
			return nil, e
		}
		raw, _ := SerializeChallenge(c)
		data["challenge"], data["method"] = raw, c["method"]
		return fault(-32043, "Payment verification failed", data)
	}
	status, data := s.fulfill(ctx, v, func(d MPPDelivery) (object, error) { return tool.Deliver(ctx, args, d) })
	receipt := asObject(v["receipt"])
	ref := asString(receipt["reference"])
	result := object{}
	text := "Payment accepted (" + ref + ")"
	switch status {
	case "delivered":
		text = "Paid " + s.label() + "; receipt " + ref + "."
	case "refund-review":
		text += " but delivery failed; it is under refund review - do not pay again."
	case "failed":
		text += " but delivery failed. Retry with the same credential - no second charge."
	default:
		text += "; delivery is still in progress elsewhere. Retry with the same credential - no second charge."
	}
	result["content"] = []object{{"type": "text", "text": text}}
	if status == "delivered" {
		maps.Copy(result, data)
	} else {
		result["isError"] = true
	}
	result["_meta"] = object{"org.paymentauth/receipt": receipt}
	return result, nil
}

// MountMPP registers a paid HTTP resource and an optional MCP tool.
func MountMPP(g *ag.Gateway, s MPPResource) error {
	s.Method = first(s.Method, "GET")
	if s.MPP == nil || s.Deliver == nil || s.Method != "GET" && s.Method != "POST" || s.MCPTool != nil && s.MCPTool.Deliver == nil {
		return errors.New("invalid MPP resource")
	}
	if _, err := AssertMoney(s.Price, true, nil); err != nil {
		return err
	}
	gated := s.Auth == nil || *s.Auth
	if s.Auth == nil && g.HasIdentity() {
		s.Auth = &gated
	}
	if err := g.Route(s.Method, s.Path, gated, s.http); err != nil {
		return err
	}
	if t := s.MCPTool; t != nil {
		return g.Tool(ag.Tool{Name: t.Name, Description: first(t.Description, s.Description, "A one-time paid tool (MPP)."), Public: true, InputSchema: t.InputSchema, TimeoutMS: t.TimeoutMS, Handle: s.tool})
	}
	return nil
}

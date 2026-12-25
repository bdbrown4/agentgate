package gateway

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
	"github.com/bdbrown4/agentgate/sdks/go/state"
)

type ApprovalRequest struct {
	ID, URL, Tool string
	Principal     Principal
	Arguments     any
	ExpiresAt     int64
}
type ApprovalChannel struct {
	Name    string
	Deliver func(context.Context, ApprovalRequest) (Object, error)
}
type ApprovalOptions struct {
	Store                                      state.Store
	Path, CSRFSecret                           string
	URL                                        func(string) string
	Require                                    []string
	Required                                   func(string, Principal) bool
	TTL                                        time.Duration
	PendingLimit                               int
	OnRequest                                  func(ApprovalRequest)
	OnEvent                                    func(Object)
	Describe                                   func(string, any) string
	AuthenticateApprover                       func(*http.Request, Object) (*Principal, error)
	SeparateRequester, AllowAnonymousDecisions bool
	Channels                                   []ApprovalChannel
}

type ApprovalCheck struct {
	Revision    string
	Independent bool
}
type ApprovalOutcome struct {
	Kind string `json:"kind"`
	ID   string `json:"id,omitempty"`
	URL  string `json:"url,omitempty"`
}
type ApprovalGate struct {
	opts    ApprovalOptions
	store   state.Store
	gateway *Gateway
}

var approvalPath = regexp.MustCompile("^(/[a-zA-Z0-9_-]+)+$")
var approvalID = regexp.MustCompile("^[a-zA-Z0-9_-]{1,128}$")

func randomToken(n int) string {
	value := make([]byte, n)
	if _, err := rand.Read(value); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(value)
}
func NewApprovalGate(o ApprovalOptions) (*ApprovalGate, error) {
	if o.Store == nil {
		o.Store = state.NewMemoryStore()
	}
	if o.Path == "" {
		o.Path = "/approvals"
	}
	if o.TTL == 0 {
		o.TTL = 5 * time.Minute
	}
	if o.PendingLimit == 0 {
		o.PendingLimit = 10
	}
	if o.CSRFSecret == "" {
		o.CSRFSecret = randomToken(32)
	}
	if !o.Store.TakeIsAtomic() || o.TTL < time.Millisecond || o.PendingLimit < 1 || !approvalPath.MatchString(o.Path) {
		return nil, errors.New("approvals require atomic state, a valid route and positive limits")
	}
	o.Require = slices.Clone(o.Require)
	o.Channels = slices.Clone(o.Channels)
	return &ApprovalGate{opts: o, store: o.Store}, nil
}
func (a *ApprovalGate) IsRequired(tool string, p Principal) bool {
	return slices.Contains(a.opts.Require, tool) || slices.Contains(a.opts.Require, "*") ||
		a.opts.Required != nil && a.opts.Required(tool, p)
}
func (a *ApprovalGate) URL(id string) string {
	if a.opts.URL != nil {
		return a.opts.URL(id)
	}
	path := a.opts.Path + "/" + id
	if a.gateway != nil {
		return a.gateway.Absolute(path)
	}
	return path
}

func (a *ApprovalGate) emit(row Object, who string, ok bool) {
	event := Object{"type": "approval", "tool": row["tool"], "approvalId": row["id"], "agent": who, "ok": ok}
	if a.gateway != nil {
		a.gateway.emit(clone(event))
	}
	if a.opts.OnEvent != nil {
		func() { defer func() { _ = recover() }(); a.opts.OnEvent(event) }()
	}
}
func approvalNow() int64 { return time.Now().UnixMilli() }
func epoch(n any) int64 {
	switch x := n.(type) {
	case float64:
		return int64(x)
	case int64:
		return x
	case int:
		return int64(x)
	}
	return 0
}
func (a *ApprovalGate) Get(ctx context.Context, id string) (Object, error) {
	v, err := a.store.Get(ctx, "approval:"+id)
	if err != nil {
		return nil, err
	}
	row := obj(v)
	if row["id"] != id || epoch(row["expiresAt"]) <= approvalNow() {
		return nil, nil
	}
	return row, nil
}

// slots removes expired entries before enforcing the cap. Moving the
// ledger's TTL cannot extend the individual deadlines inside it.
func (a *ApprovalGate) slots(ctx context.Context, principal, id string, expires int64) (bool, error) {
	key := "approval-pending:" + principal
	reserve := expires != 0
	for range 64 {
		old, err := a.store.Get(ctx, key)
		if err != nil {
			return false, err
		}
		if old == nil && !reserve {
			return true, nil
		}
		now := approvalNow()
		next := Object{}
		legacy := old != nil && obj(old) == nil
		if legacy {
			if epoch(old) > 0 {
				bindings, err := a.store.List(ctx, "approval:")
				if err != nil {
					return false, err
				}
				for _, binding := range bindings {
					other := strings.TrimPrefix(binding, "approval:")
					row, err := a.Get(ctx, other)
					if err != nil {
						return false, err
					}
					if row["status"] == "pending" && row["principalId"] == principal {
						next[other] = row["expiresAt"]
					}
				}
			}
		} else {
			for other, value := range obj(old) {
				deadline := epoch(value)
				if deadline <= 0 {
					return false, errors.New("invalid pending approval deadline")
				}
				if deadline > now {
					next[other] = deadline
				}
			}
		}
		allowed := !reserve || len(next) < a.opts.PendingLimit
		if reserve && allowed {
			next[id] = expires
		}
		if !reserve {
			delete(next, id)
		}
		if !allowed && !legacy {
			return false, nil
		}
		latest := now + 1000
		for _, value := range next {
			latest = max(latest, epoch(value))
		}
		ttl := time.Duration(latest-now) * time.Millisecond
		var won bool
		if old == nil {
			won, err = a.store.Add(ctx, key, next, ttl)
		} else {
			won, err = a.store.CompareAndSet(ctx, key, old, next, ttl)
		}
		if err != nil {
			return false, err
		}
		if won {
			return allowed, nil
		}
	}
	return false, errors.New("could not update pending approval slots")
}
func (a *ApprovalGate) release(ctx context.Context, principal, id string) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	_, err := a.slots(ctx, principal, id, 0)
	return err
}

func (a *ApprovalGate) finish(ctx context.Context, id, status string, who *Principal) (Object, error) {
	row, err := a.Get(ctx, id)
	if err != nil || row["status"] != "pending" {
		return nil, err
	}
	next := clone(row)
	next["status"] = status
	next["decidedAt"] = approvalNow()
	agent := str(row["principalName"])
	if who != nil {
		next["approverId"] = who.ID
		next["approverName"] = who.Name
		put(next, "approverTenant", who.Tenant)
		agent = who.ID
	}
	if status == "revoked" {
		agent = "revoked"
	}
	won, err := a.store.CompareAndSet(ctx, "approval:"+id, row, next, 0)
	if err != nil || !won {
		return nil, err
	}
	// A successful decision is durable regardless of pending-slot cleanup.
	a.emit(row, agent, status == "granted")
	a.releaseDecided(ctx, str(row["principalId"]), id)
	return next, nil
}
func (a *ApprovalGate) releaseDecided(ctx context.Context, principal, id string) {
	if err := a.release(ctx, principal, id); err != nil {
		log.Print("agentgate: pending approval cleanup failed after decision")
	}
}
func (a *ApprovalGate) Revoke(ctx context.Context, id string) (bool, error) {
	row, err := a.finish(ctx, id, "revoked", nil)
	return row != nil, err
}

// Decide is the trusted application API. Expose the authenticated HTTP page to reviewers.
func (a *ApprovalGate) Decide(ctx context.Context, id, decision string, who *Principal) (Object, error) {
	status := map[string]string{"approve": "granted", "deny": "denied"}[decision]
	if status == "" {
		return nil, errors.New("invalid decision")
	}
	return a.finish(ctx, id, status, who)
}
func (a *ApprovalGate) pending(id string) ApprovalOutcome {
	return ApprovalOutcome{"pending", id, a.URL(id)}
}

func approvalHash(args any) (string, error) {
	raw, err := jsonwire.StableApproval(args)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte(raw))), nil
}

// Check returns an existing pending request, spends an approved result at most
// once, or asks for a new decision. A revision change supersedes old terms.
func (a *ApprovalGate) Check(ctx context.Context, p Principal, tool string, args any, o ApprovalCheck) (ApprovalOutcome, error) {
	var empty ApprovalOutcome
	hash, err := approvalHash(args)
	if err != nil {
		return empty, err
	}
	match := "approval-match:" + p.ID + ":" + tool + ":" + hash
	ttl := a.opts.TTL
	for range 12 {
		old, err := a.store.Get(ctx, match)
		if err != nil {
			return empty, err
		}
		previous := str(old)
		if previous != "" {
			row, err := a.Get(ctx, previous)
			if err != nil {
				return empty, err
			}
			if row != nil {
				if row["principalId"] != p.ID || row["tool"] != tool || row["argsHash"] != hash {
					return empty, errors.New("approval binding mismatch")
				}
				key := "approval:" + previous
				status := row["status"]
				if str(row["revision"]) != o.Revision || str(row["tenant"]) != p.Tenant {
					if status == "pending" || status == "granted" {
						next := clone(row)
						next["status"] = "superseded"
						won, err := a.store.CompareAndSet(ctx, key, row, next, 0)
						if err != nil {
							return empty, err
						}
						if !won {
							continue
						}
						a.emit(row, p.Name, false)
						if status == "pending" {
							a.releaseDecided(ctx, p.ID, previous)
						}
					}
				} else {
					switch status {
					case "pending":
						return a.pending(previous), nil
					case "granted":
						raw, err := a.store.Take(ctx, key)
						if err != nil {
							return empty, err
						}
						grant := obj(raw)
						if grant["status"] != "granted" || epoch(grant["expiresAt"]) <= approvalNow() {
							continue
						}
						if !o.Independent || str(grant["approverId"]) != "" && grant["approverId"] != p.ID {
							return ApprovalOutcome{Kind: "approved"}, nil
						}
						a.emit(row, p.Name, false)
					case "denied":
						won, err := a.store.CompareAndSet(ctx, match, old, "", 0)
						if err != nil {
							return empty, err
						}
						if won {
							return ApprovalOutcome{Kind: "denied", ID: previous}, nil
						}
						continue
					}
				}
			}
		}
		now, id := approvalNow(), randomToken(18)
		expires := now + ttl.Milliseconds()
		fresh := Object{"id": id, "principalId": p.ID, "principalName": p.Name, "status": "pending", "argsHash": hash, "args": args, "tool": tool, "createdAt": now, "expiresAt": expires}
		put(fresh, "tenant", p.Tenant)
		put(fresh, "revision", o.Revision)
		if a.opts.Describe != nil {
			var detached any
			if err = json.Unmarshal(jsonBytes(args), &detached); err != nil {
				return empty, err
			}
			fresh["terms"] = a.opts.Describe(tool, detached)
		}
		if err := ctx.Err(); err != nil {
			return empty, err
		}
		// Once reservation begins, save both records or free the slot even
		// if the original HTTP caller has already disconnected.
		tx := context.WithoutCancel(ctx)
		reserved, err := a.slots(tx, p.ID, id, expires)
		if err != nil {
			_ = a.release(tx, p.ID, id)
			return empty, err
		}
		if !reserved {
			current, err := a.store.Get(ctx, match)
			if err != nil {
				return empty, err
			}
			if str(current) != previous {
				continue
			}
			return empty, errors.New("too many pending approvals")
		}
		won := false
		if err = a.store.Set(tx, "approval:"+id, fresh, ttl); err == nil {
			if old == nil {
				won, err = a.store.Add(tx, match, id, ttl)
			} else {
				won, err = a.store.CompareAndSet(tx, match, old, id, ttl)
			}
		}
		if err != nil {
			// A lost acknowledgement after installing the match still counts
			// as a win. Do not tear down an approval that can be reviewed.
			if current, checkErr := a.store.Get(tx, match); checkErr == nil && current == id {
				won = true
			}
		}
		if !won {
			_ = a.store.Delete(tx, "approval:"+id)
			if releaseErr := a.release(tx, p.ID, id); releaseErr != nil {
				return empty, releaseErr
			}
			if err != nil {
				return empty, err
			}
			continue
		}
		if a.opts.OnRequest != nil {
			func() {
				defer func() { _ = recover() }()
				a.opts.OnRequest(ApprovalRequest{id, a.URL(id), tool, p, args, expires})
			}()
		}
		return a.pending(id), nil
	}
	return empty, errors.New("could not create an approval request")
}

func (a *ApprovalGate) Mount(g *Gateway) error {
	if a.gateway != nil {
		return errors.New("create a separate approval gate per gateway")
	}
	a.gateway = g
	for _, method := range []string{"GET", "POST"} {
		if err := g.Route(method, a.opts.Path+"/*", false, a.handle); err != nil {
			return err
		}
	}
	return nil
}
func (a *ApprovalGate) token(row Object, approver string) string {
	mac := hmac.New(sha256.New, []byte(a.opts.CSRFSecret))
	fmt.Fprintf(mac, "%s:%s:%s:%s", row["id"], row["status"], row["argsHash"], approver)
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func approvalHTML(w http.ResponseWriter, status int, body string) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
	w.WriteHeader(status)
	fmt.Fprint(w, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Approval</title><style>body{font:16px/1.5 system-ui;max-width:40rem;margin:3rem auto;padding:0 1rem}pre{overflow:auto;background:#f6f8fa;padding:1rem}button{font:inherit;padding:.5rem 1rem;margin-right:1rem}button:first-of-type{background:#1a7f37;color:white}</style></head><body>`, body, "</body></html>")
}

// Show invisible formatting characters explicitly in the text reviewed by
// the approver. Never rewrite the arguments used for authorization or dispatch.
func approvalDisplay(text string) string {
	var out strings.Builder
	for _, r := range text {
		if unicode.Is(unicode.Cf, r) || (unicode.IsControl(r) && r != '\n' && r != '\t') ||
			r == '\u034f' || r == '\u2028' || r == '\u2029' {
			if r <= 0xffff {
				fmt.Fprintf(&out, "\\u%04x", r)
			} else {
				fmt.Fprintf(&out, "\\U%08x", r)
			}
		} else {
			out.WriteRune(r)
		}
	}
	return out.String()
}
func approvalPage(row Object, csrf string) string {
	esc := func(key string) string { return html.EscapeString(approvalDisplay(str(row[key]))) }
	var b strings.Builder
	fmt.Fprintf(&b, "<h1>Approval %s</h1><p><strong>%s</strong> wants to run as <code>%s</code>.</p>", esc("status"), esc("tool"), esc("principalName"))
	if row["terms"] != nil {
		fmt.Fprintf(&b, "<p><strong>What this does</strong> %s</p>", esc("terms"))
	}
	var args strings.Builder
	enc := json.NewEncoder(&args)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	_ = enc.Encode(row["args"])
	fmt.Fprintf(&b, "<h2>Arguments</h2><pre>%s</pre>", html.EscapeString(approvalDisplay(args.String())))
	switch row["status"] {
	case "pending":
		b.WriteString(`<form method="post">`)
		if csrf != "" {
			fmt.Fprintf(&b, `<input type="hidden" name="csrf" value="%s">`, html.EscapeString(csrf))
		}
		b.WriteString(`<button name="decision" value="approve">Approve</button><button name="decision" value="deny">Deny</button></form>`)
		fmt.Fprintf(&b, "<p>Expires %s</p>", time.UnixMilli(epoch(row["expiresAt"])).UTC().Format(time.RFC3339))
	case "superseded":
		b.WriteString("<p>These terms changed. Review the newer request.</p>")
	default:
		by := ""
		if row["approverName"] != nil {
			by = " by " + esc("approverName")
		}
		fmt.Fprintf(&b, "<p>This request was %s%s. You can close this page.</p>", esc("status"), by)
	}
	return b.String()
}

func (a *ApprovalGate) handle(w http.ResponseWriter, r *http.Request, _ Principal) {
	id := strings.TrimPrefix(strings.TrimRight(r.URL.Path, "/"), a.gateway.Path(a.opts.Path+"/"))
	missing := func() { jsonResponse(w, 404, Object{"error": "not_found"}) }
	if !approvalID.MatchString(id) {
		missing()
		return
	}
	row, err := a.Get(r.Context(), id)
	if err != nil {
		approvalHTML(w, 500, "Internal error")
		return
	}
	if row == nil {
		missing()
		return
	}
	var who *Principal
	csrf := ""
	if a.opts.AuthenticateApprover != nil {
		who, err = a.opts.AuthenticateApprover(r, clone(row))
		if err != nil || who == nil || who.Anonymous || who.ID == "" {
			approvalHTML(w, 401, "Sign in to decide this request.")
			return
		}
		if !slices.Contains(who.Scopes, "approvals:admin") {
			if str(row["tenant"]) != "" && row["tenant"] != who.Tenant {
				missing()
				return
			}
			if a.opts.SeparateRequester && row["principalId"] == who.ID {
				approvalHTML(w, 403, "The requester cannot approve their own request.")
				return
			}
		}
		csrf = a.token(row, who.ID)
	} else if a.opts.AllowAnonymousDecisions {
		csrf = a.token(row, "")
	} else if r.Method == "POST" {
		approvalHTML(w, 401, "Approval decisions need an authenticated approver.")
		return
	}
	if r.Method == "GET" {
		approvalHTML(w, 200, approvalPage(row, csrf))
		return
	}
	if values := r.Header.Values("Origin"); len(values) > 0 {
		source := origin(r.Header.Get("Origin"))
		if len(values) != 1 || source == nil || source.String() != a.gateway.opts.URL {
			approvalHTML(w, 403, "Approval must come from the same origin.")
			return
		}
	}
	if values := r.Header.Values("Sec-Fetch-Site"); len(values) > 0 && (len(values) != 1 || values[0] != "same-origin" && values[0] != "none") {
		approvalHTML(w, 403, "Approval must come from the same origin.")
		return
	}
	data, err := io.ReadAll(r.Body)
	if err != nil {
		approvalHTML(w, 400, "Invalid form.")
		return
	}
	form, err := url.ParseQuery(string(data))
	if err != nil {
		approvalHTML(w, 400, "Invalid form.")
		return
	}
	if csrf != "" && !hmac.Equal([]byte(csrf), []byte(form.Get("csrf"))) {
		approvalHTML(w, 403, "This form is stale or did not come from the approval page.")
		return
	}
	decision := form.Get("decision")
	if decision != "approve" && decision != "deny" {
		jsonResponse(w, 400, Object{"error": "invalid_decision"})
		return
	}
	changed, err := a.Decide(r.Context(), id, decision, who)
	if err != nil {
		approvalHTML(w, 500, "Internal error")
		return
	}
	if changed != nil {
		approvalHTML(w, 200, approvalPage(changed, ""))
		return
	}
	current, err := a.Get(r.Context(), id)
	if err != nil || current == nil {
		missing()
		return
	}
	approvalHTML(w, 409, approvalPage(current, ""))
}

func (a *ApprovalGate) Authorize(c *Call, info, args, params Object, modern bool) (Object, error) {
	p, name := c.Principal, str(info["name"])
	if info["requiresApproval"] != true && !a.IsRequired(name, p) {
		return nil, nil
	}
	invalid := func(msg string) (Object, error) { return Object{"error": Object{"code": -32602, "message": msg}}, nil }
	if modern && has(params, "requestState") {
		id := str(params["requestState"])
		if id == "" {
			return invalid("Unknown, expired or already-used requestState: retry the original call")
		}
		raw, err := a.store.Take(c, "mcp:mrtr:"+id)
		if err != nil {
			return nil, err
		}
		pin := obj(raw)
		if pin == nil {
			return invalid("Unknown, expired or already-used requestState: retry the original call")
		}
		var expected any
		if err = json.Unmarshal([]byte(str(pin["args"])), &expected); err != nil {
			return nil, err
		}
		before, err := approvalHash(expected)
		if err != nil {
			return nil, err
		}
		after, err := approvalHash(args)
		if err != nil {
			return nil, err
		}
		if pin["principal"] != p.ID || pin["tool"] != name || before != after {
			return invalid("requestState does not match this principal, tool and arguments")
		}
	}
	if action := obj(obj(params["inputResponses"])["approval"])["action"]; modern && (action == "decline" || action == "cancel") {
		return failure("Approval declined: the call was not executed."), nil
	}
	outcome, err := a.Check(c, p, name, args, ApprovalCheck{})
	if err != nil {
		return failure("Approval service unavailable; the call was not executed. Try again later."), nil
	}
	if outcome.Kind == "approved" {
		return nil, nil
	}
	link := a.URL(outcome.ID)
	notice := Object{"id": outcome.ID, "url": link, "tool": name, "status": outcome.Kind, "channel": "link"}
	if outcome.Kind == "denied" {
		reply := failure("Approval denied: a human rejected this call.")
		reply["structuredContent"] = Object{"approval": notice}
		return reply, nil
	}
	if modern && obj(c.Capabilities["elicitation"]) != nil {
		token := randomID()
		raw := string(responseJSON(args))
		if err = a.store.Set(c, "mcp:mrtr:"+token, Object{"principal": p.ID, "tool": name, "args": raw, "approvalId": outcome.ID}, 10*time.Minute); err != nil {
			return nil, err
		}
		schema := Object{"type": "object", "properties": Object{"decision": Object{"type": "string", "enum": []string{"approve", "deny"}, "title": "Decision"}}, "required": []string{"decision"}}
		message := fmt.Sprintf("Approve %s? It will run with your permissions. The human must decide at %s - answering here alone does not authorize it. Arguments: %.300s", name, link, approvalDisplay(raw))
		input := Object{"method": "elicitation/create", "params": Object{"mode": "form", "message": message, "requestedSchema": schema}}
		return Object{"resultType": "input_required", "inputRequests": Object{"approval": input}, "requestState": token}, nil
	}
	reply := failure("Approval required: open " + link + " and approve, then retry this call.")
	for _, channel := range a.opts.Channels {
		result := func() (out Object) {
			defer func() { _ = recover() }()
			r, err := channel.Deliver(c, ApprovalRequest{ID: outcome.ID, URL: link, Tool: name, Principal: p, Arguments: clone(args)})
			if err == nil && r != nil {
				return clone(r)
			}
			return nil
		}()
		if result != nil {
			reply = result
			notice["channel"] = channel.Name
			break
		}
	}
	if info["outputSchema"] != nil {
		reply["isError"] = true
	}
	structured := obj(reply["structuredContent"])
	if structured == nil {
		structured = Object{}
	}
	structured["approval"] = notice
	reply["structuredContent"] = structured
	return reply, nil
}

package payments

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
	"github.com/bdbrown4/agentgate/sdks/go/state"
)

const MPPDraft = "draft-httpauth-payment-01"
const MPPMCPBinding = "draft-payment-transport-mcp-00"
const paymentHeader = "Payment-Authorization"

type MPPError struct {
	Code    string
	Receipt map[string]any
}

func (e *MPPError) Error() string    { return e.Code }
func mppError(code string) *MPPError { return &MPPError{Code: code} }

var errMPPFormat = mppError("malformed")
var mppFields = []string{"realm", "id", "method", "intent", "request", "expires", "digest", "description", "opaque", "header"}
var mppParam = regexp.MustCompile(`^([a-zA-Z0-9_-]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*`)
var mppStart = regexp.MustCompile(`(?i)^Payment\s+`)
var controls = regexp.MustCompile(`[\x00-\x1f\x7f]`)
var unescape = regexp.MustCompile(`\\(.)`)
var b64 = base64.RawURLEncoding

func mppMAC(value, secret string) []byte {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(value))
	return m.Sum(nil)
}
func mppSame(a, b string) bool { return hmac.Equal([]byte(a), []byte(b)) }
func paymentObject(v object) (string, error) {
	text, err := jsonwire.Stable(v)
	if err != nil {
		return "", err
	}
	return b64.EncodeToString([]byte(text)), nil
}

// SerializeChallenge quotes a Payment challenge for WWW-Authenticate.
func SerializeChallenge(c map[string]any) (string, error) {
	for _, v := range c {
		s, ok := v.(string)
		if !ok || controls.MatchString(s) {
			return "", errMPPFormat
		}
	}
	if field, ok := c["header"]; ok && field != paymentHeader {
		return "", errMPPFormat
	}
	var pairs []string
	for i, k := range mppFields {
		s := asString(c[k])
		if s == "" {
			if i < 5 {
				return "", errMPPFormat
			}
			continue
		}
		s = strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`)
		pairs = append(pairs, k+`="`+s+`"`)
	}
	raw := "Payment " + strings.Join(pairs, ", ")
	if len(raw) > 65536 {
		return "", errMPPFormat
	}
	return raw, nil
}
func ParseChallenge(raw string) (map[string]any, error) {
	if len(raw) > 65536 || controls.MatchString(strings.ReplaceAll(raw, "\t", "")) {
		return nil, errMPPFormat
	}
	s := strings.TrimSpace(raw)
	if !mppStart.MatchString(s) {
		return nil, errMPPFormat
	}
	s = mppStart.ReplaceAllString(s, "")
	fields := object{}
	for {
		m := mppParam.FindStringSubmatch(s)
		if m == nil {
			return nil, errMPPFormat
		}
		k := strings.ToLower(m[1])
		if _, ok := fields[k]; ok || controls.MatchString(m[2]) {
			return nil, errMPPFormat
		}
		fields[k] = unescape.ReplaceAllString(m[2], "$1")
		s = s[len(m[0]):]
		if s == "" {
			break
		}
		if s[0] != ',' {
			return nil, errMPPFormat
		}
		s = strings.TrimSpace(s[1:])
	}
	if _, e := SerializeChallenge(fields); e != nil {
		return nil, e
	}
	out := object{}
	for _, k := range mppFields {
		if asString(fields[k]) != "" {
			out[k] = fields[k]
		}
	}
	return out, nil
}
func EncodeCredential(c map[string]any) (string, error) { return paymentObject(c) }
func EncodeReceipt(r map[string]any) (string, error)    { return paymentObject(r) }
func DecodeCredential(s string) (map[string]any, error) {
	if len(s) > 1048576 {
		return nil, errMPPFormat
	}
	data, e := ap2Decode(strings.TrimSpace(mppStart.ReplaceAllString(s, "")))
	if e != nil {
		return nil, errMPPFormat
	}
	v, e := jsonwire.StrictObject(data)
	if e != nil || asObject(v["payload"]) == nil {
		return nil, errMPPFormat
	}
	if c := asObject(v["challenge"]); c != nil {
		v["challenge"], e = SerializeChallenge(c)
		if e != nil {
			return nil, errMPPFormat
		}
	}
	if _, ok := v["challenge"].(string); !ok {
		return nil, errMPPFormat
	}
	return v, nil
}

// MPPMethod checks a proof of an existing payment. Verify must not initiate
// settlement. Return &MPPError{Code:"verification_failed"} only for an
// explicit refusal. Timeouts, panics and other errors leave the result
// uncertain. To permit another check with the same proof after a transient
// error, implement Idempotent() bool or advertise idempotent:true.
type MPPMethod interface {
	Capabilities() map[string]any
	Verify(context.Context, map[string]any, map[string]any) (string, error)
}
type SandboxMPPMethod struct{ secret string }

func NewSandboxMPPMethod(secret string) (*SandboxMPPMethod, error) {
	if !sandboxEnabled() {
		return nil, errors.New("sandbox MPP requires an isolated test environment with AGENTGATE_ALLOW_SANDBOX=1")
	}
	if secret == "" {
		secret = rand.Text()
	}
	return &SandboxMPPMethod{secret}, nil
}
func (s *SandboxMPPMethod) Idempotent() bool { return true }
func (s *SandboxMPPMethod) Capabilities() map[string]any {
	return object{"name": "sandbox", "versions": []string{"1"}, "simulated": true}
}
func (s *SandboxMPPMethod) Issue(id string) map[string]any {
	return object{"proof": b64.EncodeToString(mppMAC(id, s.secret))}
}
func (s *SandboxMPPMethod) Verify(_ context.Context, c, payload map[string]any) (string, error) {
	if !sandboxEnabled() {
		return "", mppError("verification_failed")
	}
	id := asString(c["id"])
	if len(id) < 16 || !mppSame(asString(payload["proof"]), asString(s.Issue(id)["proof"])) {
		return "", mppError("verification_failed")
	}
	return "mpp_sbx_" + id[:16], nil
}

type MPPOptions struct {
	Store                                      state.Store
	Realm, ChallengeKey, DefaultMethod, Intent string
	Methods                                    []MPPMethod
	TTL, Lease                                 time.Duration
	Now                                        func() time.Time
}
type MPP struct {
	opts      MPPOptions
	retention time.Duration
}

func NewMPP(opts MPPOptions) (*MPP, error) {
	if strings.ContainsAny(opts.Realm+opts.Intent, "|") {
		return nil, errors.New("MPP realm and intent cannot contain |")
	}
	if opts.Store == nil || !opts.Store.TakeIsAtomic() || opts.Realm == "" || controls.MatchString(opts.Realm) || opts.ChallengeKey == "" || opts.Lease < 0 || opts.TTL < 0 {
		return nil, errors.New("MPP requires an atomic store, key, realm and positive durations")
	}
	if opts.TTL == 0 {
		opts.TTL = 5 * time.Minute
	}
	if opts.Lease == 0 {
		opts.Lease = 30 * time.Second
	}
	if opts.Intent == "" {
		opts.Intent = "charge"
	}
	m := &MPP{opts, opts.TTL + time.Minute}
	if _, e := m.Method(opts.DefaultMethod); e != nil {
		return nil, e
	}
	return m, nil
}
func (m *MPP) Method(name string) (MPPMethod, error) {
	for _, v := range m.opts.Methods {
		if v.Capabilities()["name"] == name {
			return v, nil
		}
	}
	return nil, mppError("unsupported_method")
}
func (m *MPP) id(c object) (string, error) {
	fields := []string{"mpp1"}
	for _, k := range []string{"realm", "method", "intent", "request", "expires", "digest", "opaque", "header"} {
		s := asString(c[k])
		if k == "header" && s == "" {
			continue
		}
		if strings.Contains(s, "|") || controls.MatchString(s) {
			return "", errMPPFormat
		}
		fields = append(fields, s)
	}
	return hex.EncodeToString(mppMAC(strings.Join(fields, "|"), m.opts.ChallengeKey)[:16]), nil
}

type MPPIssueOptions struct{ Method, Description, Opaque, Header string }

func (m *MPP) Issue(request map[string]any, options MPPIssueOptions) (map[string]any, error) {
	name := first(options.Method, m.opts.DefaultMethod)
	if _, e := m.Method(name); e != nil {
		return nil, e
	}
	raw, e := jsonwire.Stable(request)
	if e != nil {
		return nil, e
	}
	opaque := options.Opaque
	if opaque == "" {
		opaque, _ = paymentObject(object{"nonce": rand.Text()})
	}
	c := object{"realm": m.opts.Realm, "method": name, "intent": m.opts.Intent, "request": b64.EncodeToString([]byte(raw)),
		"expires": stamp(instant(m.opts.Now).Add(m.opts.TTL)), "digest": "sha-256=" + ap2Hash(raw), "opaque": opaque}
	if options.Header != "" {
		c["header"] = options.Header
	}
	if options.Description != "" {
		c["description"] = options.Description
	}
	c["id"], e = m.id(c)
	if e != nil {
		return nil, e
	}
	if _, e = SerializeChallenge(c); e != nil {
		return nil, e
	}
	return c, nil
}
func (m *MPP) Verify(ctx context.Context, value string, request map[string]any, method string) (map[string]any, error) {
	return m.verify(ctx, value, request, method, "")
}
func (m *MPP) verify(ctx context.Context, value string, request object, method, transport string) (object, error) {
	cred, e := DecodeCredential(value)
	if e != nil {
		return nil, e
	}
	c, e := ParseChallenge(asString(cred["challenge"]))
	if e != nil || transport != "" && first(asString(c["header"]), "Authorization") != transport {
		return nil, mppError("invalid_challenge")
	}
	if method != "" && c["method"] != method {
		return nil, mppError("method_mismatch")
	}
	id, e := m.id(c)
	if e != nil || !mppSame(id, asString(c["id"])) || c["realm"] != m.opts.Realm || c["intent"] != m.opts.Intent {
		return nil, mppError("invalid_challenge")
	}
	raw, e := paymentObject(request)
	if e != nil || c["request"] != raw {
		return nil, mppError("request_mismatch")
	}
	expires, e := time.Parse(time.RFC3339Nano, asString(c["expires"]))
	if e != nil {
		return nil, mppError("expired")
	}
	verifier, e := m.Method(asString(c["method"]))
	if e != nil {
		return nil, e
	}
	payload := asObject(cred["payload"])
	encoded, e := jsonwire.Stable(payload)
	if e != nil {
		return nil, e
	}
	proof := ap2Hash(encoded)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return m.processProof(context.WithoutCancel(ctx), verifier, c, payload, proof, expires)
}

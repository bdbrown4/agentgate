package gateway

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	jose "github.com/go-jose/go-jose/v4"
)

// JWTOptions pins an issuer, an accepted audience and public verification keys.
// Use JWKS or JWKSURI. A zero value for timing uses the documented default.
// To disable early-refresh cooldown, set RefreshCooldown to a pointer to zero.
type JWTOptions struct {
	Issuer, JWKSURI                string
	JWKS                           Object
	Audience                       []string
	AllowAnyAudience               bool
	Algorithms                     []string
	ScopesClaim, NameClaim         string
	ClockTolerance, Cache, Timeout time.Duration
	RefreshCooldown                *time.Duration
	MaxBytes                       int64
	Client                         *http.Client
}

// IntrospectionOptions authenticates an opaque token over RFC 7662 HTTP Basic.
// Supply raw client credentials. End-user tokens must return a stable sub or
// username. A token with only client_id is treated as an application identity.
type IntrospectionOptions struct {
	Endpoint, ClientID, ClientSecret string
	// Namespace defaults to Endpoint. Keep it stable and unique per issuer.
	Namespace              string
	Audience               []string
	AllowAnyAudience       bool
	ScopesClaim, NameClaim string
	Timeout                time.Duration
	MaxBytes               int64
	Client                 *http.Client
}

type provider struct {
	endpoint string
	client   *http.Client
	timeout  time.Duration
	size     int64
}

var errProviderUnavailable = errors.New("identity provider temporarily unavailable")

func newProvider(uri string, client *http.Client, timeout time.Duration, size int64) (provider, error) {
	u, err := url.Parse(uri)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" ||
		u.Scheme != "https" && !(u.Scheme == "http" && slices.Contains([]string{"localhost", "127.0.0.1", "::1"}, u.Hostname())) {
		return provider{}, errors.New("identity endpoint requires HTTPS except on loopback")
	}
	if timeout == 0 {
		timeout = 5 * time.Second
	}
	if size == 0 {
		size = 1 << 20
	}
	if timeout < 0 || size < 0 || size >= 1<<62 {
		return provider{}, errors.New("invalid provider limits")
	}
	var tr http.RoundTripper = directTransport
	if client != nil && client.Transport != nil {
		tr = client.Transport
	}
	locked := &http.Client{Transport: tr, Timeout: timeout, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	return provider{uri, locked, timeout, size}, nil
}
func (p provider) read(ctx context.Context, token, id, secret string) (Object, error) {
	verb := "GET"
	var body io.Reader
	if token != "" {
		verb = "POST"
		body = strings.NewReader(url.Values{"token": {token}, "token_type_hint": {"access_token"}}.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, verb, p.endpoint, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Accept-Encoding", "identity")
	if token != "" {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		// RFC 6749 §2.3.1 encodes each component before joining them with ':'.
		req.SetBasicAuth(formCredential(id), formCredential(secret))
	}
	res, err := p.client.Do(req)
	if err != nil {
		return nil, errProviderUnavailable
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests || res.StatusCode >= 500 {
		return nil, errProviderUnavailable
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 || res.ContentLength > p.size {
		return nil, errors.New("invalid identity response")
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, p.size+1))
	if err != nil {
		return nil, errProviderUnavailable
	}
	var doc Object
	if int64(len(raw)) > p.size || json.Unmarshal(raw, &doc) != nil || doc == nil {
		return nil, errors.New("invalid identity document")
	}
	return doc, nil
}

func formCredential(raw string) string {
	return strings.NewReplacer("%2A", "*", "~", "%7E").Replace(url.QueryEscape(raw))
}

func audienceMatches(claim any, accepted []string, anyAudience bool) bool {
	if anyAudience {
		return true
	}
	if v, ok := claim.(string); ok {
		return v != "" && slices.Contains(accepted, v)
	}
	if values, ok := claim.([]any); ok {
		for _, raw := range values {
			if v := str(raw); v != "" && slices.Contains(accepted, v) {
				return true
			}
		}
	}
	return false
}
func fromClaims(doc Object, id, nameClaim, scopeClaim string) *Principal {
	name := id
	for _, k := range []string{nameClaim, "name", "username", "sub"} {
		if k != "" && str(doc[k]) != "" {
			name = str(doc[k])
			break
		}
	}
	scopes := []string{}
	fields := []string{"scope", "scp", "roles", "permissions"}
	if scopeClaim != "" {
		fields = []string{scopeClaim}
	}
	for _, k := range fields {
		switch v := doc[k].(type) {
		case string:
			scopes = append(scopes, strings.FieldsFunc(v, func(ch rune) bool { return ch == ',' || unicode.IsSpace(ch) })...)
		case []any:
			for _, s := range v {
				if str(s) != "" {
					scopes = append(scopes, str(s))
				}
			}
		}
		if len(scopes) > 0 {
			break
		}
	}
	return &Principal{ID: id, Name: name, Scopes: scopes}
}

func NewIntrospectionAuthenticator(o IntrospectionOptions) (Authenticator, error) {
	if (len(o.Audience) == 0 && !o.AllowAnyAudience) || o.ClientID == "" || o.ClientSecret == "" {
		return nil, errors.New("introspection needs an audience and client credentials")
	}
	p, err := newProvider(o.Endpoint, o.Client, o.Timeout, o.MaxBytes)
	if err != nil {
		return nil, err
	}
	if o.Namespace == "" {
		o.Namespace = o.Endpoint
	}
	if strings.TrimSpace(o.Namespace) == "" {
		return nil, errors.New("empty introspection namespace")
	}
	namespace := oauthHash(o.Namespace)
	o.Audience = slices.Clone(o.Audience)
	return func(r *http.Request) (*Principal, error) {
		t := credential(r)
		if t == "" {
			return nil, nil
		}
		doc, err := p.read(r.Context(), t, o.ClientID, o.ClientSecret)
		if errors.Is(err, errProviderUnavailable) {
			return nil, err
		}
		if err != nil || doc["active"] != true || !audienceMatches(doc["aud"], o.Audience, o.AllowAnyAudience) {
			return nil, nil
		}
		key, kind := "sub", "user"
		if _, ok := doc[key]; !ok {
			key, kind = "username", "username"
			if _, ok := doc[key]; !ok {
				key, kind = "client_id", "client"
			}
		}
		sub := str(doc[key])
		if strings.TrimSpace(sub) == "" {
			return nil, nil
		}
		return fromClaims(doc, "introspect-"+kind+":"+namespace+":"+sub, o.NameClaim, o.ScopesClaim), nil
	}, nil
}

var jwtAlgorithms = []string{"RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"}

type jwksCache struct {
	mu                      sync.Mutex
	source                  provider
	ttl, cooldown           time.Duration
	keys                    []Object
	pending                 chan struct{}
	expires, refresh, retry time.Time
}

func keyList(doc Object) ([]Object, error) {
	raw, ok := doc["keys"].([]any)
	if !ok {
		return nil, errors.New("expected JWKS keys")
	}
	keys := make([]Object, 0, len(raw))
	for _, v := range raw {
		k := obj(v)
		if str(k["kty"]) == "" {
			return nil, errors.New("invalid JWKS entry")
		}
		keys = append(keys, k)
	}
	return keys, nil
}
func (s *jwksCache) load() {
	// A request cancellation releases the waiter but cannot poison the shared fetch.
	ctx, cancel := context.WithTimeout(context.Background(), s.source.timeout)
	defer cancel()
	body, err := s.source.read(ctx, "", "", "")
	keys, keyErr := keyList(body)
	s.mu.Lock()
	defer s.mu.Unlock()
	if err != nil || keyErr != nil {
		s.retry = time.Now().Add(max(time.Second, min(5*time.Second, s.cooldown)))
	} else {
		s.keys = keys
		s.expires = time.Now().Add(s.ttl)
		s.retry = time.Time{}
	}
	close(s.pending)
	s.pending = nil
}

var errSigningKeysUnavailable = errors.New("signing keys temporarily unavailable")

func (s *jwksCache) lookup(ctx context.Context, kid string) ([]Object, error) {
	s.mu.Lock()
	now := time.Now()
	fresh := now.Before(s.expires)
	if fresh && (kid == "" || slices.ContainsFunc(s.keys, func(k Object) bool { return k["kid"] == kid })) {
		keys := s.keys
		s.mu.Unlock()
		return keys, nil
	}
	if s.pending == nil {
		if now.Before(s.retry) || fresh && now.Before(s.refresh) {
			keys := s.keys
			s.mu.Unlock()
			if fresh {
				return keys, nil
			}
			return nil, errSigningKeysUnavailable
		}
		if fresh {
			s.refresh = now.Add(s.cooldown)
		}
		s.pending = make(chan struct{})
		go s.load()
	}
	done := s.pending
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-done:
		s.mu.Lock()
		defer s.mu.Unlock()
		if time.Now().Before(s.expires) {
			return s.keys, nil
		}
		return nil, errSigningKeysUnavailable
	}
}

func compatibleJWK(k Object, alg, kid string) bool {
	if kid != "" && k["kid"] != kid || k["use"] != nil && k["use"] != "sig" || k["alg"] != nil && k["alg"] != alg {
		return false
	}
	if ops, ok := k["key_ops"]; ok && !slices.Contains(asStrings(ops), "verify") {
		return false
	}
	switch alg {
	case "ES256":
		return k["kty"] == "EC" && k["crv"] == "P-256"
	case "ES384":
		return k["kty"] == "EC" && k["crv"] == "P-384"
	case "ES512":
		return k["kty"] == "EC" && k["crv"] == "P-521"
	case "EdDSA":
		return k["kty"] == "OKP" && k["crv"] == "Ed25519"
	default:
		return k["kty"] == "RSA" && slices.Contains(jwtAlgorithms, alg)
	}
}
func (o JWTOptions) valid(c Object) bool {
	now := float64(time.Now().Unix())
	skew := o.ClockTolerance.Seconds()
	exp, ok := c["exp"].(float64)
	if !ok || exp+skew <= now || c["iss"] != o.Issuer || str(c["sub"]) == "" || !audienceMatches(c["aud"], o.Audience, o.AllowAnyAudience) {
		return false
	}
	if n, present := c["nbf"]; present {
		nbf, number := n.(float64)
		if !number || nbf-skew > now {
			return false
		}
	}
	return true
}

// NewJWTAuthenticator verifies access tokens using only the configured JWKS.
// Header key URLs and embedded public keys are never consulted.
func NewJWTAuthenticator(o JWTOptions) (Authenticator, error) {
	if o.Issuer == "" || len(o.Audience) == 0 && !o.AllowAnyAudience || o.ClockTolerance < 0 || o.Cache < 0 {
		return nil, errors.New("invalid JWT issuer, audience or timing")
	}
	o.Audience = slices.Clone(o.Audience)
	if o.Algorithms == nil {
		o.Algorithms = jwtAlgorithms
	}
	o.Algorithms = slices.Clone(o.Algorithms)
	if o.Cache == 0 {
		o.Cache = 10 * time.Minute
	}
	cache := &jwksCache{ttl: o.Cache, cooldown: 30 * time.Second}
	if o.RefreshCooldown != nil {
		cache.cooldown = *o.RefreshCooldown
	}
	if cache.cooldown < 0 {
		return nil, errors.New("negative JWKS cooldown")
	}
	var err error
	var inline []Object
	if o.JWKS != nil {
		inline, err = keyList(clone(o.JWKS))
	} else {
		cache.source, err = newProvider(o.JWKSURI, o.Client, o.Timeout, o.MaxBytes)
	}
	if err != nil {
		return nil, err
	}
	return func(r *http.Request) (*Principal, error) {
		token := credential(r)
		parts := strings.Split(token, ".")
		if len(parts) != 3 {
			return nil, nil
		}
		raw, err := base64.RawURLEncoding.DecodeString(parts[0])
		var h Object
		if err != nil || json.Unmarshal(raw, &h) != nil || h["crit"] != nil {
			return nil, nil
		}
		alg, kid := str(h["alg"]), str(h["kid"])
		if _, present := h["kid"]; present && kid == "" {
			return nil, nil
		}
		if !slices.Contains(jwtAlgorithms, alg) || !slices.Contains(o.Algorithms, alg) {
			return nil, nil
		}
		jws, err := jose.ParseSignedCompact(token, []jose.SignatureAlgorithm{jose.SignatureAlgorithm(alg)})
		if err != nil {
			return nil, nil
		}
		var preview Object
		if json.Unmarshal(jws.UnsafePayloadWithoutVerification(), &preview) != nil || !o.valid(preview) {
			return nil, nil
		}
		keys := inline
		if keys == nil {
			keys, err = cache.lookup(r.Context(), kid)
			if err != nil {
				return nil, err
			}
		}
		for _, k := range keys {
			if !compatibleJWK(k, alg, kid) {
				continue
			}
			var jwk jose.JSONWebKey
			if json.Unmarshal(jsonBytes(k), &jwk) != nil || !jwk.IsPublic() || !jwk.Valid() {
				continue
			}
			signed, err := jws.Verify(jwk.Key)
			var doc Object
			if err == nil && json.Unmarshal(signed, &doc) == nil && o.valid(doc) {
				return fromClaims(doc, "jwt:"+o.Issuer+"#"+str(doc["sub"]), o.NameClaim, o.ScopesClaim), nil
			}
		}
		return nil, nil
	}, nil
}

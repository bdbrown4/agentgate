package gateway

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
	jose "github.com/go-jose/go-jose/v4"
)

func TestIntrospectionPrincipalSeparation(t *testing.T) {
	transport := agentTransport(func(r *http.Request) (*http.Response, error) {
		id, secret, ok := r.BasicAuth()
		if !ok || id != "a%3Ab+%2B*" || secret != "%25%26%7E" {
			t.Fatalf("bad form encoding %q %q", id, secret)
		}
		response := Object{"active": true, "client_id": "same", "display": "untrusted name"}
		token := r.FormValue("token")
		switch token {
		case "app":
		case "subject":
			response["sub"] = "same"
			response["username"] = "alt"
		case "invalid":
			response["username"] = ""
		default:
			response["username"] = token
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(jsonBytes(response))))}, nil
	})
	seen := map[string]bool{}
	for _, ns := range []string{"https://one.example/lookup", "https://two.example/lookup", "tenant"} {
		o := IntrospectionOptions{ClientID: "a:b +*", ClientSecret: "%&~", Endpoint: ns, Client: &http.Client{Transport: transport}, AllowAnyAudience: true, NameClaim: "display"}
		if ns == "tenant" {
			o.Endpoint = "https://one.example/lookup"
			o.Namespace = ns
		}
		auth, err := NewIntrospectionAuthenticator(o)
		if err != nil {
			t.Fatal(err)
		}
		for token, kind := range map[string]string{"subject": "user", "app": "client", "same": "username", "other": "username", "invalid": ""} {
			r := httptest.NewRequest("GET", "/", nil)
			r.Header.Set("Authorization", "Bearer "+token)
			p, err := auth(r)
			if err != nil {
				t.Fatal(err)
			}
			if kind == "" {
				if p != nil {
					t.Fatal("invalid username collapsed into app identity")
				}
				continue
			}
			identity := "same"
			if token == "other" {
				identity = "other"
			}
			want := "introspect-" + kind + ":" + oauthHash(ns) + ":" + identity
			if p == nil || p.Name != "untrusted name" || p.ID != want || seen[p.ID] {
				t.Fatal(p, want)
			}
			seen[p.ID] = true
		}
	}
}

func TestJWTSignaturesAndColdCacheOutage(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	_, stranger, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signed := func(k ed25519.PrivateKey) string {
		t.Helper()
		key := jose.SigningKey{Algorithm: jose.EdDSA, Key: k}
		signer, err := jose.NewSigner(key, (&jose.SignerOptions{}).WithHeader("kid", "local"))
		if err != nil {
			t.Fatal(err)
		}
		msg, err := signer.Sign(jsonBytes(Object{"sub": "test", "aud": "local", "iss": "issuer", "exp": time.Now().Add(time.Hour).Unix()}))
		if err != nil {
			t.Fatal(err)
		}
		s, err := msg.CompactSerialize()
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	good, bad := signed(priv), signed(stranger)
	keys := Object{"keys": []any{jose.JSONWebKey{Key: pub, KeyID: "local", Algorithm: "EdDSA", Use: "sig"}}}
	o := JWTOptions{Issuer: "issuer", Audience: []string{"local"}, JWKS: keys}
	auth, err := NewJWTAuthenticator(o)
	if err != nil {
		t.Fatal(err)
	}
	g, err := New(Options{URL: "https://example.org", Name: "Keys", Authenticators: []Authenticator{auth}})
	if err != nil {
		t.Fatal(err)
	}
	const body = `{"id":1,"jsonrpc":"2.0","method":"tools/list"}`
	if request(g, good, body).Code != 200 || request(g, bad, body).Code != 401 {
		t.Fatal("signature verification")
	}
	var calls atomic.Int32
	o.JWKS = nil
	o.JWKSURI = "https://keys.example/jwks"
	o.Client = &http.Client{Transport: agentTransport(func(*http.Request) (*http.Response, error) {
		calls.Add(1)
		return &http.Response{StatusCode: 503, Body: http.NoBody}, nil
	})}
	auth, err = NewJWTAuthenticator(o)
	if err != nil {
		t.Fatal(err)
	}
	g, err = New(Options{URL: "https://example.org", Name: "Keys", Authenticators: []Authenticator{auth}})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		assertUnavailable(t, request(g, good, body))
	}
	if calls.Load() != 1 {
		t.Fatal(calls.Load())
	}
}

func assertUnavailable(t *testing.T, w *httptest.ResponseRecorder) {
	t.Helper()
	if w.Code != 503 || w.Header().Get("Retry-After") == "" || w.Header().Get("WWW-Authenticate") != "" || !strings.Contains(w.Body.String(), "temporarily_unavailable") {
		t.Fatalf("%d %v %s", w.Code, w.Header(), w.Body.String())
	}
}

type offlineOAuthStore struct{ state.Store }

func (s offlineOAuthStore) Get(context.Context, string) (any, error) {
	return nil, errors.New("store unavailable")
}

func TestIdentityServiceAvailability(t *testing.T) {
	mem := state.NewMemoryStore()
	defer mem.Dispose()
	for _, provider := range []int{0, 400, 429, 502, -1} {
		for _, limited := range []bool{false, true} {
			opts := Options{URL: "https://example.org", Name: "Auth", Required: true}
			if limited {
				lim, err := NewRateLimiter(RateLimitOptions{Max: 2})
				if err != nil {
					t.Fatal(err)
				}
				opts.RateLimit = lim
			}
			if provider == 0 {
				auth, err := NewOAuthServer(OAuthOptions{Store: offlineOAuthStore{mem}})
				if err != nil {
					t.Fatal(err)
				}
				opts.OAuth = auth
			} else {
				transport := agentTransport(func(*http.Request) (*http.Response, error) {
					if provider < 0 {
						return nil, io.ErrUnexpectedEOF
					}
					return &http.Response{StatusCode: provider, Body: http.NoBody}, nil
				})
				auth, err := NewIntrospectionAuthenticator(IntrospectionOptions{Endpoint: "https://id.example/check", ClientID: "client", ClientSecret: "local", AllowAnyAudience: true, Client: &http.Client{Transport: transport}})
				if err != nil {
					t.Fatal(err)
				}
				opts.Authenticators = []Authenticator{auth}
			}
			g, err := New(opts)
			if err != nil {
				t.Fatal(err)
			}
			w := request(g, "agt_test", "{}")
			r := httptest.NewRequest("GET", "/", nil)
			r.Header.Set("Authorization", "Bearer agt_test")
			w2 := httptest.NewRecorder()
			if p := g.RequireAuth(w2, r); p != nil {
				t.Fatal("unexpected principal")
			}
			for _, rec := range []*httptest.ResponseRecorder{w, w2} {
				if provider == 400 {
					if rec.Code != 401 || rec.Header().Get("WWW-Authenticate") == "" {
						t.Fatal(rec.Code)
					}
				} else {
					assertUnavailable(t, rec)
				}
			}
		}
	}
}

func oauthEndpoint(g *Gateway, path, body string) *httptest.ResponseRecorder {
	verb := "POST"
	if body == "" {
		verb = "GET"
	}
	r := httptest.NewRequest(verb, "https://example.org"+path, strings.NewReader(body))
	r.Header.Set("X-API-Key", "reviewer")
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	return w
}

func TestOAuthClientLimitsAndAuthorizationQuery(t *testing.T) {
	auth, err := NewOAuthServer(OAuthOptions{})
	if err != nil {
		t.Fatal(err)
	}
	g, err := New(Options{URL: "https://example.org", Name: "Auth", OAuth: auth, Keys: []APIKey{{Key: "reviewer", Scopes: []string{"read"}}}})
	if err != nil {
		t.Fatal(err)
	}
	redirect := "https://app.example/cb?a=1;2&b=a%20b"
	register := func(name, padding string) *httptest.ResponseRecorder {
		return oauthEndpoint(g, "/oauth/register", string(jsonBytes(Object{"redirect_uris": []string{redirect}, "client_name": name, "padding": padding})))
	}
	if register(strings.Repeat("λ", 201), "").Code != 400 || register("ok", strings.Repeat("a", 65536)).Code != 400 {
		t.Fatal("oversized clients accepted")
	}
	ok := register(strings.Repeat("λ", 200), "")
	var client Object
	if ok.Code != 201 || json.Unmarshal(ok.Body.Bytes(), &client) != nil {
		t.Fatal(ok.Code)
	}
	path := "/oauth/authorize?" + url.Values{"response_type": {"code"}, "client_id": {str(client["client_id"])}, "code_challenge_method": {"S256"}, "code_challenge": {"challenge"}, "scope": {"read"}, "redirect_uri": {redirect}}.Encode()
	if w := oauthEndpoint(g, path+"&state=one%", ""); w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_request") {
		t.Fatal(w.Code, w.Header())
	}
	w := oauthEndpoint(g, path+"&state=one;two", "")
	if w.Code != 302 || !strings.HasPrefix(w.Header().Get("Location"), redirect+"&code=") || !strings.HasSuffix(w.Header().Get("Location"), "&state=one%3Btwo") {
		t.Fatal(w.Code, w.Header())
	}
}

func TestOAuthRefreshPreflight(t *testing.T) {
	ctx := context.Background()
	store := state.NewMemoryStore()
	defer store.Dispose()
	var down bool
	const clientID = "https://app.example/meta"
	const redirect = "https://app.example/cb"
	const resource = "https://example.org/mcp"
	o := OAuthOptions{Store: store, AllowClientMetadataDocuments: true, ClientMetadataHosts: []string{"app.example"}, FetchMetadata: func(_ context.Context, id string) (Object, error) {
		if down {
			return nil, errors.New("offline")
		}
		return Object{"client_id": id, "redirect_uris": []any{redirect}}, nil
	}}
	auth, err := NewOAuthServer(o)
	if err != nil {
		t.Fatal(err)
	}
	g, err := New(Options{URL: "https://example.org", Name: "Auth", OAuth: auth, Keys: []APIKey{{Key: "reviewer", Scopes: []string{"read"}}}, Audience: []string{resource, "https://example.org/a2a"}})
	if err != nil {
		t.Fatal(err)
	}
	verifier := strings.Repeat("A", 50)
	path := "/oauth/authorize?" + url.Values{"response_type": {"code"}, "client_id": {clientID}, "code_challenge_method": {"S256"}, "code_challenge": {oauthHash(verifier)}, "scope": {"read"}, "redirect_uri": {redirect}, "resource": {resource}}.Encode()
	w := oauthEndpoint(g, path, "")
	if w.Code != 302 {
		t.Fatal(w.Code, w.Body)
	}
	dest, err := url.Parse(w.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	code := dest.Query().Get("code")
	w = oauthEndpoint(g, "/oauth/token", url.Values{"grant_type": {"authorization_code"}, "client_id": {clientID}, "redirect_uri": {redirect}, "code_verifier": {verifier}, "code": {code}}.Encode())
	var tokens Object
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &tokens) != nil {
		t.Fatal(w.Code, w.Body)
	}
	refresh := func(client, target string) *httptest.ResponseRecorder {
		return oauthEndpoint(g, "/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {str(tokens["refresh_token"])}, "client_id": {client}, "resource": {target}}.Encode())
	}
	if w = refresh("https://other.example/meta", resource); w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_grant") {
		t.Fatal(w.Code, w.Body)
	}
	if w = refresh(clientID, "https://example.org/a2a"); w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_target") {
		t.Fatal(w.Code, w.Body)
	}
	key, _, _, err := auth.lookup(ctx, clientID)
	if err != nil || key == "" {
		t.Fatal(err)
	}
	if err := store.Delete(ctx, key); err != nil {
		t.Fatal(err)
	}
	down = true
	assertUnavailable(t, refresh(clientID, resource))
	if p, e := auth.VerifyToken(ctx, str(tokens["access_token"])); e != nil || p == nil {
		t.Fatal(p, e)
	}
	down = false
	if w = refresh(clientID, resource); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	if w = refresh(clientID, resource); w.Code != 400 {
		t.Fatal("replay accepted")
	}
	if p, e := auth.VerifyToken(ctx, str(tokens["access_token"])); e != nil || p != nil {
		t.Fatal("replayed grant still active")
	}
}

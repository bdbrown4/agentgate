package gateway

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/bdbrown4/agentgate/sdks/go/internal/publicnet"
	"github.com/bdbrown4/agentgate/sdks/go/state"
)

const resourceMetadataPath = "/.well-known/oauth-protected-resource"
const authorizationMetadataPath = "/.well-known/oauth-authorization-server"
const registrationLifetime = 24 * time.Hour
const maxClientMetadata = 64 << 10

var errOAuthMetadataUnavailable = errors.New("OAuth client metadata temporarily unavailable")

type OAuthAuthorization struct {
	ClientID, ClientName, RedirectURI string
	Scopes                            []string
	Request                           *http.Request
}

// An explicit grant with no Subject is single use and cannot be refreshed.
// A Response lets the host render a login or consent page instead.
type OAuthDecision struct {
	Allow    bool
	Subject  string
	Scopes   []string
	Response http.Handler
}
type OAuthRefresh struct {
	ClientID, Subject string
	Scopes            []string
}
type OAuthOptions struct {
	Store                                                            state.Store
	Issuer                                                           string
	CodeTTL, AccessTokenTTL, RefreshTokenTTL, RefreshFamilyTTL       time.Duration
	DisableRefresh, AllowWildcardScope, AllowClientMetadataDocuments bool
	ClientMetadataHosts                                              []string
	OnAuthorize                                                      func(context.Context, OAuthAuthorization) (OAuthDecision, error)
	OnRefresh                                                        func(context.Context, OAuthRefresh) (bool, error)
	// A custom transport must enforce the same public-destination controls.
	FetchMetadata func(context.Context, string) (Object, error)
}
type OAuthServer struct {
	conf           OAuthOptions
	g              *Gateway
	store          state.Store
	issuer, prefix string
	audience       []string
}

func NewOAuthServer(o OAuthOptions) (*OAuthServer, error) {
	if o.Store == nil {
		o.Store = state.NewMemoryStore()
	}
	if !o.Store.TakeIsAtomic() {
		return nil, errors.New("OAuth requires atomic consumption")
	}
	if o.CodeTTL == 0 {
		o.CodeTTL = 5 * time.Minute
	}
	if o.AccessTokenTTL == 0 {
		o.AccessTokenTTL = time.Hour
	}
	if o.RefreshTokenTTL == 0 {
		o.RefreshTokenTTL = 30 * registrationLifetime
	}
	if o.RefreshFamilyTTL == 0 {
		o.RefreshFamilyTTL = o.RefreshTokenTTL
	}
	if min(o.CodeTTL, o.AccessTokenTTL, o.RefreshTokenTTL, o.RefreshFamilyTTL) < time.Millisecond {
		return nil, errors.New("invalid OAuth lifetime")
	}
	o.ClientMetadataHosts = slices.Clone(o.ClientMetadataHosts)
	for i, h := range o.ClientMetadataHosts {
		o.ClientMetadataHosts[i] = strings.ToLower(h)
	}
	return &OAuthServer{conf: o, store: o.Store}, nil
}
func oauthHash(s string) string {
	d := sha256.Sum256([]byte(s))
	return base64.RawURLEncoding.EncodeToString(d[:])
}
func oauthID(ref ...any) string {
	v, err := StableStringify(ref)
	if err != nil {
		panic(err)
	}
	return oauthHash(v)
}
func oauthNow() int64 { return time.Now().UnixMilli() }
func (s *OAuthServer) key(kind, token string) string {
	return s.prefix + "grants2:" + kind + ":" + oauthHash(token)
}
func (s *OAuthServer) Issuer() string     { return s.issuer }
func (s *OAuthServer) Audience() []string { return slices.Clone(s.audience) }
func (s *OAuthServer) SupportedScopes() []string {
	var out []string
	for _, key := range s.g.keys {
		for _, scope := range key.principal.Scopes {
			if !slices.Contains(out, scope) {
				out = append(out, scope)
			}
		}
	}
	if len(out) == 0 {
		return []string{"*"}
	}
	return out
}
func (s *OAuthServer) canRefresh(who Object) bool {
	return !s.conf.DisableRefresh && who["kind"] != "grant" && (s.conf.OnAuthorize == nil || s.conf.OnRefresh != nil)
}
func (s *OAuthServer) grants() []string {
	if s.canRefresh(nil) {
		return []string{"authorization_code", "refresh_token"}
	}
	return []string{"authorization_code"}
}
func (s *OAuthServer) AuthorizationServerMetadata() Object {
	return Object{"issuer": s.issuer, "authorization_endpoint": s.g.Absolute("/oauth/authorize"), "token_endpoint": s.g.Absolute("/oauth/token"),
		"registration_endpoint": s.g.Absolute("/oauth/register"), "response_types_supported": []string{"code"}, "grant_types_supported": s.grants(),
		"code_challenge_methods_supported": []string{"S256"}, "token_endpoint_auth_methods_supported": []string{"none"}, "scopes_supported": s.SupportedScopes()}
}
func (s *OAuthServer) ProtectedResourceMetadata() Object {
	return Object{"resource": s.audience[0], "authorization_servers": []string{s.issuer}, "bearer_methods_supported": []string{"header"}, "scopes_supported": s.SupportedScopes()}
}
func (s *OAuthServer) Mount(g *Gateway) error {
	if s.g != nil {
		return errors.New("create a new OAuthServer per gateway")
	}
	s.g = g
	s.issuer = strings.TrimRight(s.conf.Issuer, "/")
	if s.issuer == "" {
		s.issuer = g.issuerBase + g.opts.BasePath
	}
	s.prefix = "oauth:" + oauthHash(s.issuer) + ":"
	for _, value := range g.opts.Audience {
		s.audience = append(s.audience, strings.TrimRight(value, "/"))
	}
	if len(s.audience) == 0 {
		s.audience = []string{s.issuer}
	}
	for _, r := range []struct {
		method, path string
		fn           Route
	}{
		{"GET", authorizationMetadataPath, func(w http.ResponseWriter, _ *http.Request, _ Principal) {
			jsonResponse(w, 200, s.AuthorizationServerMetadata())
		}},
		{"GET", resourceMetadataPath, func(w http.ResponseWriter, _ *http.Request, _ Principal) {
			jsonResponse(w, 200, s.ProtectedResourceMetadata())
		}},
		{"POST", "/oauth/register", s.handle(s.register)},
		{"GET", "/oauth/authorize", s.handle(s.authorize)},
		{"POST", "/oauth/token", s.handle(s.token)},
	} {
		if err := g.Route(r.method, r.path, false, r.fn); err != nil {
			return err
		}
	}
	return nil
}
func (s *OAuthServer) handle(fn func(http.ResponseWriter, *http.Request) error) Route {
	return func(w http.ResponseWriter, r *http.Request, _ Principal) {
		w.Header().Set("Cache-Control", "no-store")
		if err := fn(w, r); err != nil {
			if errors.Is(err, errOAuthMetadataUnavailable) {
				identityUnavailable(w, err)
				return
			}
			jsonResponse(w, 500, Object{"error": "server_error"})
		}
	}
}
func oauthError(w http.ResponseWriter, code string) error {
	status := 400
	if code == "invalid_client" {
		status = 401
		w.Header().Set("WWW-Authenticate", `Basic realm="agentgate"`)
	}
	jsonResponse(w, status, Object{"error": code})
	return nil
}
func (s *OAuthServer) VerifyToken(ctx context.Context, token string) (*Principal, error) {
	if !strings.HasPrefix(token, "agt_") {
		return nil, nil
	}
	row, err := recordAt(ctx, s.store, s.key("access", token))
	if err != nil || str(row["family"]) == "" {
		return nil, err
	}
	valid := false
	for _, v := range asStrings(row["audience"]) {
		if slices.Contains(s.audience, v) {
			valid = true
			break
		}
	}
	if !valid {
		return nil, nil
	}
	grant, err := recordAt(ctx, s.store, s.key("family", str(row["family"])))
	if err != nil || epoch(grant["expiresAt"]) <= oauthNow() || epoch(row["expiresAt"]) <= oauthNow() {
		return nil, err
	}
	who := obj(grant["approver"])
	if who == nil {
		return nil, nil
	}
	id := "oauth:" + oauthID(s.issuer, grant["clientId"], who["kind"], who["id"])
	return &Principal{ID: id, Name: id, Scopes: asStrings(grant["scopes"])}, nil
}
func validRedirects(doc Object) []string {
	var out []string
	for _, raw := range list(doc["redirect_uris"]) {
		uri, ok := raw.(string)
		if !ok {
			continue
		}
		u, err := url.Parse(uri)
		if err != nil || len(uri) > 2048 || strings.ContainsAny(uri, "#\\ ") || u.Hostname() == "" || u.User != nil ||
			u.Scheme != "https" && !(u.Scheme == "http" && slices.Contains([]string{"localhost", "127.0.0.1", "::1"}, u.Hostname())) {
			return nil
		}
		out = append(out, uri)
	}
	if len(out) > 5 {
		return nil
	}
	return out
}
func (s *OAuthServer) client(doc Object, id string, uris []string) Object {
	row := Object{"client_id": id, "redirect_uris": uris, "token_endpoint_auth_method": "none", "grant_types": s.grants(), "response_types": []string{"code"}}
	if name, ok := doc["client_name"].(string); ok {
		row["client_name"] = name
	}
	return row
}
func (s *OAuthServer) register(w http.ResponseWriter, r *http.Request) error {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxClientMetadata+1))
	var doc Object
	if err != nil || len(raw) > maxClientMetadata || json.Unmarshal(raw, &doc) != nil || utf8.RuneCountInString(str(doc["client_name"])) > 200 {
		return oauthError(w, "invalid_client_metadata")
	}
	uris := validRedirects(doc)
	if len(uris) == 0 {
		return oauthError(w, "invalid_redirect_uri")
	}
	ctx := r.Context()
	count, err := s.store.Incr(ctx, s.prefix+"registrations", 0)
	if err != nil {
		return err
	}
	slot := strconv.FormatInt(count%1000, 10)
	client := s.client(doc, "agc_"+slot+"_"+randomToken(32), uris)
	stored := clone(client)
	stored["registeredAt"] = oauthNow()
	added, err := s.store.Add(ctx, s.prefix+"client:"+slot, stored, registrationLifetime)
	if err != nil {
		return err
	}
	if !added {
		w.Header().Set("Retry-After", "60")
		jsonResponse(w, 429, Object{"error": "temporarily_unavailable", "error_description": "Registration capacity reached"})
		return nil
	}
	jsonResponse(w, 201, client)
	return nil
}

var clientSlot = regexp.MustCompile("^agc_([0-9]{1,3})_")

func (s *OAuthServer) metadataAllowed(id string) bool {
	if !s.conf.AllowClientMetadataDocuments {
		return false
	}
	u, err := url.Parse(id)
	if err != nil || u.Scheme != "https" || u.User != nil || strings.ContainsAny(id, "#\\") {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") ||
		s.conf.ClientMetadataHosts != nil && !slices.Contains(s.conf.ClientMetadataHosts, host) {
		return false
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return publicnet.Allowed(ip)
	}
	return !strings.Contains(host, "%")
}
func (s *OAuthServer) fetchClient(ctx context.Context, id string) (Object, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if s.conf.FetchMetadata != nil {
		return s.conf.FetchMetadata(ctx, id)
	}
	req, err := http.NewRequestWithContext(ctx, "GET", id, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	client := publicnet.Client(5 * time.Second)
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxClientMetadata+1))
	var doc Object
	if err != nil || res.StatusCode < 200 || res.StatusCode >= 300 || len(raw) > maxClientMetadata || json.Unmarshal(raw, &doc) != nil {
		return nil, errors.New("invalid client document")
	}
	return doc, nil
}
func (s *OAuthServer) lookup(ctx context.Context, id string) (string, Object, string, error) {
	match := clientSlot.FindStringSubmatch(id)
	var key string
	if match != nil {
		key = s.prefix + "client:" + match[1]
	} else if s.metadataAllowed(id) {
		hash := sha256.Sum256([]byte(id))
		key = fmt.Sprintf("%smetadata:%d", s.prefix, binary.BigEndian.Uint32(hash[:4])%1000)
	} else {
		return "", nil, "invalid_client", nil
	}
	row, err := recordAt(ctx, s.store, key)
	if err != nil {
		return "", nil, "", err
	}
	if row["client_id"] == id && epoch(row["registeredAt"])+registrationLifetime.Milliseconds() > oauthNow() {
		return key, row, "", nil
	}
	if match != nil {
		return "", nil, "invalid_client", nil
	}
	doc, err := s.fetchClient(ctx, id)
	if err != nil {
		return "", nil, "", errOAuthMetadataUnavailable
	}
	if doc["client_id"] != id || len(jsonBytes(doc)) > maxClientMetadata || utf8.RuneCountInString(str(doc["client_name"])) > 200 {
		return "", nil, "invalid_client", nil
	}
	uris := validRedirects(clone(doc))
	if len(uris) == 0 {
		return "", nil, "invalid_redirect_uri", nil
	}
	row = clone(s.client(doc, id, uris))
	row["registeredAt"] = oauthNow()
	if err := s.store.Set(ctx, key, row, registrationLifetime); err != nil {
		return "", nil, "", err
	}
	return key, row, "", nil
}

func (s *OAuthServer) binding(form url.Values, base []string) []string {
	var out []string
	for _, item := range form["resource"] {
		v := strings.TrimRight(item, "/")
		if !slices.Contains(s.audience, v) || base != nil && !slices.Contains(base, v) {
			return nil
		}
		out = append(out, v)
	}
	if len(out) > 0 {
		return out
	}
	if base != nil {
		return base
	}
	return s.audience
}
func (s *OAuthServer) supported(scope string, supported []string) bool {
	return slices.Contains(supported, scope) && (scope != "*" || s.conf.AllowWildcardScope)
}
func (s *OAuthServer) authorize(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	q, err := url.ParseQuery(strings.ReplaceAll(r.URL.RawQuery, ";", "%3B"))
	if err != nil {
		return oauthError(w, "invalid_request")
	}
	clientID, uri := q.Get("client_id"), q.Get("redirect_uri")
	key, client, code, err := s.lookup(ctx, clientID)
	if err != nil {
		return err
	}
	if code != "" {
		return oauthError(w, code)
	}
	if !slices.Contains(asStrings(client["redirect_uris"]), uri) {
		return oauthError(w, "invalid_request")
	}
	used := oauthID(clientID, client["registeredAt"], client["redirect_uris"])
	redirect := func(field, value string) error {
		dest, err := url.Parse(uri)
		if err != nil {
			return err
		}
		fields := make(url.Values)
		fields.Set(field, value)
		if q.Has("state") {
			fields.Set("state", q.Get("state"))
		}
		if dest.RawQuery != "" {
			dest.RawQuery += "&"
		}
		dest.RawQuery += fields.Encode()
		w.Header().Set("Location", dest.String())
		w.WriteHeader(http.StatusFound)
		return nil
	}
	denied := func(reason string) error {
		prior, err := s.store.Get(ctx, key+":used")
		if err != nil {
			return err
		}
		if prior == used {
			return redirect("error", reason)
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(400)
		_, _ = io.WriteString(w, "<!doctype html><title>Authorization error</title><h1>Authorization error</h1><p>"+html.EscapeString(reason)+"</p>")
		return nil
	}
	if q.Get("response_type") != "code" {
		return denied("unsupported_response_type")
	}
	challenge := q.Get("code_challenge")
	if challenge == "" || q.Get("code_challenge_method") != "S256" {
		return denied("invalid_request")
	}
	audience := s.binding(q, nil)
	if len(audience) == 0 {
		return denied("invalid_target")
	}
	supported := s.SupportedScopes()
	requested := supported
	if q.Has("scope") {
		requested = strings.Fields(q.Get("scope"))
	}
	scopes := []string{}
	for _, k := range requested {
		if s.supported(k, supported) {
			scopes = append(scopes, k)
		}
	}
	var who Object
	if s.conf.OnAuthorize != nil {
		d, err := s.conf.OnAuthorize(ctx, OAuthAuthorization{clientID, str(client["client_name"]), uri, slices.Clone(scopes), r})
		if err != nil {
			return err
		}
		if d.Response != nil {
			d.Response.ServeHTTP(w, r)
			return nil
		}
		if !d.Allow {
			return denied("access_denied")
		}
		if d.Subject == "" {
			who = Object{"kind": "grant", "id": randomToken(32)}
		} else if strings.TrimSpace(d.Subject) == "" {
			return denied("access_denied")
		} else {
			who = Object{"kind": "subject", "id": d.Subject}
		}
		if d.Scopes != nil {
			scopes = slices.DeleteFunc(scopes, func(k string) bool { return !slices.Contains(d.Scopes, k) })
		}
	} else {
		if len(s.g.keys) == 0 {
			return denied("access_denied")
		}
		digest := sha256.Sum256([]byte(credential(r)))
		for _, k := range s.g.keys {
			if subtle.ConstantTimeCompare(digest[:], k.digest[:]) == 1 {
				if !k.principal.Has(scopes...) {
					return denied("invalid_scope")
				}
				who = Object{"kind": "key", "id": base64.RawURLEncoding.EncodeToString(digest[:])}
				break
			}
		}
		if who == nil {
			w.Header().Set("WWW-Authenticate", `Bearer realm="agentgate", resource_metadata="`+s.g.Absolute(resourceMetadataPath)+`"`)
			jsonResponse(w, 401, Object{"error": "unauthorized"})
			return nil
		}
	}
	if len(scopes) == 0 {
		return denied("invalid_scope")
	}
	handle := "agcode_" + randomToken(32)
	row := Object{"clientId": clientID, "redirectUri": uri, "approver": who, "codeChallenge": challenge, "scopes": scopes, "audience": audience,
		"expiresAt": oauthNow() + s.conf.CodeTTL.Milliseconds()}
	if err := s.store.Set(ctx, s.key("code", handle), row, s.conf.CodeTTL); err != nil {
		return err
	}
	left := epoch(client["registeredAt"]) + registrationLifetime.Milliseconds() - oauthNow()
	if left > 0 {
		if err := s.store.Set(ctx, key+":used", used, time.Duration(left)*time.Millisecond); err != nil {
			return err
		}
	}
	return redirect("code", handle)
}
func (s *OAuthServer) stillAuthorized(ctx context.Context, grant Object, refresh bool) (bool, error) {
	id := str(grant["clientId"])
	_, client, code, err := s.lookup(ctx, id)
	if err != nil || code != "" || !slices.Contains(asStrings(client["redirect_uris"]), str(grant["redirectUri"])) {
		return false, err
	}
	scopes := asStrings(grant["scopes"])
	supported := s.SupportedScopes()
	for _, scope := range scopes {
		if !s.supported(scope, supported) {
			return false, nil
		}
	}
	who := obj(grant["approver"])
	if who["kind"] == "key" {
		if s.conf.OnAuthorize != nil {
			return false, nil
		}
		for _, key := range s.g.keys {
			if base64.RawURLEncoding.EncodeToString(key.digest[:]) == who["id"] {
				return key.principal.Has(scopes...), nil
			}
		}
		return false, nil
	}
	if s.conf.OnAuthorize == nil {
		return false, nil
	}
	if !refresh {
		return true, nil
	}
	if who["kind"] != "subject" || s.conf.OnRefresh == nil {
		return false, nil
	}
	return s.conf.OnRefresh(ctx, OAuthRefresh{id, str(who["id"]), scopes})
}
func (s *OAuthServer) token(w http.ResponseWriter, r *http.Request) error {
	if !strings.EqualFold(strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0]), "application/x-www-form-urlencoded") {
		return oauthError(w, "invalid_request")
	}
	ctx := r.Context()
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	q, err := url.ParseQuery(string(data))
	if err != nil {
		return oauthError(w, "invalid_request")
	}
	id := q.Get("client_id")
	invalid := func() error { return oauthError(w, "invalid_grant") }
	var grant Object
	var audience []string
	var family string
	switch q.Get("grant_type") {
	case "authorization_code":
		raw, err := s.store.Take(ctx, s.key("code", q.Get("code")))
		if err != nil {
			return err
		}
		row := obj(raw)
		who := obj(row["approver"])
		verifier := q.Get("code_verifier")
		if who == nil || row["clientId"] != id || row["redirectUri"] != q.Get("redirect_uri") ||
			epoch(row["expiresAt"]) <= oauthNow() || len(verifier) < 43 || len(verifier) > 128 ||
			subtle.ConstantTimeCompare([]byte(oauthHash(verifier)), []byte(str(row["codeChallenge"]))) != 1 {
			return invalid()
		}
		audience = s.binding(q, asStrings(row["audience"]))
		if len(audience) == 0 {
			return oauthError(w, "invalid_target")
		}
		allowed, err := s.stillAuthorized(ctx, row, false)
		if err != nil {
			return err
		}
		if !allowed || epoch(row["expiresAt"]) <= oauthNow() {
			return invalid()
		}
		family = randomToken(32)
		ttl := s.conf.AccessTokenTTL
		if s.canRefresh(who) {
			ttl = s.conf.RefreshFamilyTTL
		}
		grant = Object{"clientId": id, "redirectUri": row["redirectUri"], "approver": who, "scopes": row["scopes"], "expiresAt": oauthNow() + ttl.Milliseconds()}
		if err := s.store.Set(ctx, s.key("family", family), grant, ttl); err != nil {
			return err
		}
	case "refresh_token":
		token := q.Get("refresh_token")
		row, err := recordAt(ctx, s.store, s.key("refresh", token))
		if err != nil {
			return err
		}
		family = str(row["family"])
		if family == "" {
			return invalid()
		}
		familyKey := s.key("family", family)
		grant, err = recordAt(ctx, s.store, familyKey)
		if err != nil {
			return err
		}
		if epoch(grant["expiresAt"]) <= oauthNow() || grant["clientId"] != id {
			return invalid()
		}
		// Resource and authorization preflight must not consume a one-use
		// ticket on a correctable request or temporary metadata outage.
		audience = s.binding(q, asStrings(row["audience"]))
		if len(audience) == 0 {
			return oauthError(w, "invalid_target")
		}
		valid := s.canRefresh(obj(grant["approver"])) && epoch(row["expiresAt"]) > oauthNow()
		if valid {
			valid, err = s.stillAuthorized(ctx, grant, true)
			if err != nil {
				return err
			}
		}
		ticket, err := s.store.Take(ctx, s.key("redeem", token))
		if err != nil {
			return err
		}
		if !valid || ticket != true {
			if err := s.store.Delete(ctx, familyKey); err != nil {
				return err
			}
			return invalid()
		}
	default:
		return oauthError(w, "unsupported_grant_type")
	}
	return s.issue(w, ctx, family, grant, audience)
}
func (s *OAuthServer) issue(w http.ResponseWriter, ctx context.Context, family string, grant Object, audience []string) error {
	now := oauthNow()
	left := time.Duration(epoch(grant["expiresAt"])-now) * time.Millisecond
	if left <= 0 {
		return oauthError(w, "invalid_grant")
	}
	access := "agt_" + randomToken(32)
	ttl := min(left, s.conf.AccessTokenTTL)
	row := Object{"family": family, "audience": audience, "expiresAt": now + ttl.Milliseconds()}
	if err := s.store.Set(ctx, s.key("access", access), row, ttl); err != nil {
		return err
	}
	out := Object{"access_token": access, "token_type": "Bearer", "expires_in": ttl.Milliseconds() / 1000, "scope": strings.Join(asStrings(grant["scopes"]), " ")}
	if s.canRefresh(obj(grant["approver"])) {
		token := "agr_" + randomToken(32)
		ticket := min(s.conf.RefreshTokenTTL, left)
		link := Object{"family": family, "audience": audience, "expiresAt": now + ticket.Milliseconds()}
		if err := s.store.Set(ctx, s.key("refresh", token), link, left); err != nil {
			return err
		}
		if err := s.store.Set(ctx, s.key("redeem", token), true, ticket); err != nil {
			return err
		}
		out["refresh_token"] = token
	}
	w.Header().Set("Pragma", "no-cache")
	jsonResponse(w, 200, out)
	return nil
}

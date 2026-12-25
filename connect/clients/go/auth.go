package main

import (
	"cmp"
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"net/http/httptest"
	"sync"
	"time"
)

func (c *consumer) auth(ctx context.Context, r obj) (any, error) {
	var auth gateway.Authenticator
	var err error
	if r["endpoint"] != nil {
		auth, err = gateway.NewIntrospectionAuthenticator(gateway.IntrospectionOptions{
			Endpoint: str(r["endpoint"]), ClientID: cmp.Or(str(r["clientId"]), "app"), ClientSecret: cmp.Or(str(r["clientSecret"]), "secret"), Audience: stringsOf(r["audience"]),
			Namespace: str(r["namespace"]), AllowAnyAudience: r["allowAnyAudience"] == true, NameClaim: str(r["nameClaim"]), ScopesClaim: str(r["scopesClaim"]),
		})
	} else {
		o := gateway.JWTOptions{Issuer: str(r["issuer"]), Audience: stringsOf(r["audience"]), JWKSURI: str(r["jwksUri"]), AllowAnyAudience: r["allowAnyAudience"] == true,
			ScopesClaim: str(r["scopesClaim"]), NameClaim: str(r["nameClaim"]), ClockTolerance: time.Second * time.Duration(integer(r["clockToleranceSeconds"])),
			Timeout: time.Duration(integer(r["jwksTimeoutMs"])) * time.Millisecond, MaxBytes: int64(integer(r["jwksMaxBytes"]))}
		o.JWKS, _ = r["jwks"].(obj)
		if r["algorithms"] != nil {
			o.Algorithms = stringsOf(r["algorithms"])
		}
		auth, err = gateway.NewJWTAuthenticator(o)
	}
	if err != nil {
		return nil, err
	}
	tokens := r["tokens"].([]any)
	out := make([]any, len(tokens))
	var wg sync.WaitGroup
	for i, k := range tokens {
		f := func() {
			req := httptest.NewRequestWithContext(ctx, "GET", site, nil)
			req.Header.Set("Authorization", "Bearer "+str(k))
			if p, err := auth(req); err != nil {
				out[i] = obj{"error": "temporarily_unavailable", "status": 503}
			} else if p != nil {
				out[i] = obj{"id": p.ID, "name": p.Name, "scopes": p.Scopes, "anonymous": p.Anonymous}
			}
		}
		if r["parallel"] == true {
			wg.Go(f)
		} else {
			f()
		}
	}
	wg.Wait()
	return out, nil
}
func stringsOf(v any) []string {
	var out []string
	for _, s := range v.([]any) {
		out = append(out, str(s))
	}
	return out
}

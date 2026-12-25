package main

import (
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"net/http"
	"time"
)

func (c *consumer) oauth(ctx context.Context, r obj) (any, error) {
	const subject = "user & <A> 🥞"
	o := gateway.OAuthOptions{Store: c.store, AllowWildcardScope: r["wildcard"] == true, AllowClientMetadataDocuments: r["cimd"] == true,
		ClientMetadataHosts: []string{"app.example"}, FetchMetadata: func(_ context.Context, u string) (obj, error) {
			if r["metadataOffline"] == true {
				return nil, context.DeadlineExceeded
			}
			return obj{"client_id": u, "redirect_uris": []any{"https://app.example/return"}}, nil
		}}
	ms := func(k string) time.Duration { return time.Duration(integer(r[k])) * time.Millisecond }
	o.CodeTTL = ms("codeMs")
	o.AccessTokenTTL = ms("accessMs")
	o.RefreshTokenTTL = ms("refreshMs")
	o.DisableRefresh = r["refreshMs"] != nil && o.RefreshTokenTTL == 0
	o.RefreshFamilyTTL = ms("familyMs")
	if mode := str(r["consent"]); mode != "" {
		o.OnAuthorize = func(_ context.Context, _ gateway.OAuthAuthorization) (gateway.OAuthDecision, error) {
			grant := gateway.OAuthDecision{Allow: true, Scopes: []string{"quote"}}
			switch mode {
			case "login":
				grant.Response = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Error(w, "Login requested", 403) })
			case "deny":
				grant.Allow = false
			case "once":
			default:
				grant.Subject = subject
			}
			return grant, nil
		}
		o.OnRefresh = func(_ context.Context, g gateway.OAuthRefresh) (bool, error) {
			return mode == "user" && g.Subject == subject, nil
		}
	}
	auth, err := gateway.NewOAuthServer(o)
	if err != nil {
		return nil, err
	}
	cfg := gateway.Options{Name: "OAuth test", URL: site, BasePath: "/api", Required: true, Audience: []string{site + "/api/mcp", site + "/api/a2a"}}
	for _, k := range []gateway.APIKey{{Key: "alice", Scopes: []string{"quote", "stock"}}, {Key: "bob", Scopes: []string{"quote"}}, {Key: "all", Scopes: []string{"*"}}} {
		if r["removed"] != k.Key {
			cfg.Keys = append(cfg.Keys, k)
		}
	}
	if r["resources"] != nil {
		cfg.Audience = stringsOf(r["resources"])
	}
	if r["external"] == true {
		cfg.AuthorizationServers = []string{"https://id.example"}
	} else {
		cfg.OAuth = auth
	}
	g, err := gateway.New(cfg)
	if err != nil {
		return nil, err
	}
	if tok, ok := r["verify"].(string); ok {
		p, err := auth.VerifyToken(ctx, tok)
		if p == nil || err != nil {
			return nil, err
		}
		return obj{"id": p.ID, "name": p.Name, "scopes": p.Scopes, "anonymous": p.Anonymous}, nil
	}
	return exchange(ctx, g, r)
}

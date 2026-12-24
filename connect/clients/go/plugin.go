package main

import (
	"context"
	"errors"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func (c *consumer) plugin(ctx context.Context, r obj) (any, error) {
	var events []obj
	g, err := gateway.New(gateway.Options{Name: "Plugins", URL: site, Keys: []gateway.APIKey{{Key: "trusted", Scopes: []string{"read"}}}, OnEvent: func(event obj) { events = append(events, event) }})
	if err != nil {
		return nil, err
	}
	reg := g.Provider("tools")
	prefix := str(r["prefix"])
	key := "list"
	if prefix != "" {
		key = prefix + "__" + key
	}
	replies := func() []any {
		var results []any
		for _, item := range r["requests"].([]any) {
			resp, _ := exchange(ctx, g, item.(obj))
			results = append(results, resp)
		}
		return results
	}
	add := func(owner string, scoped, more, implicit bool) error {
		return g.UseNamed(owner, prefix, func(api gateway.PluginAPI) error {
			var scopes []string
			label := "old"
			if scoped {
				scopes = []string{"read"}
				label = "new"
			}
			handle := func(*gateway.Call, obj) (obj, error) {
				return obj{"content": []any{obj{"type": "text", "text": label}}}, nil
			}
			if err := api.Tool(gateway.Tool{Name: "list", Handle: handle, Public: !scoped && !implicit, Scopes: scopes}); err != nil {
				return err
			}
			if more {
				if err := api.Resource(gateway.Resource{URI: "shop://menu", Name: "Menu", Read: handle}); err != nil {
					return err
				}
				if err := api.Prompt(gateway.Prompt{Name: "browse", Get: handle}); err != nil {
					return err
				}
				return api.Skill(obj{"id": "suggest", "name": "Suggest", "description": "Suggest an item."})
			}
			return nil
		})
	}
	out := obj{"before": replies()}
	rev := []uint64{reg.Revision()}
	if err := add("catalog", false, true, false); err != nil {
		return nil, err
	}
	var conflict *gateway.RegistryConflictError
	out["duplicate"] = errors.As(add("conflict", false, false, false), &conflict) && conflict.ExistingOwner == "catalog" && conflict.NewOwner == "conflict"
	out["open"] = replies()
	owners := []string{}
	for i, k := range []string{"tools", "resources", "prompts", "skills"} {
		p := g.Provider(k)
		owners = append(owners, p.OwnerOf(str(p.List()[0][[]string{"name", "uri", "name", "id"}[i]])))
	}
	out["owners"] = owners
	rev = append(rev, reg.Revision())
	out["removed"] = g.Unregister("tools", key)
	out["missing"] = g.Unregister("tools", key)
	out["blocked"] = add("unclassified", false, false, true) != nil
	out["deleted"] = replies()
	rev = append(rev, reg.Revision())
	if err := add("private", true, false, false); err != nil {
		return nil, err
	}
	reg.Get(key)["scopes"] = nil
	out["scoped"] = replies()
	out["revisions"] = append(rev, reg.Revision())
	out["events"] = events
	return out, nil
}

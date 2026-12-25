package main

import (
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"net/http"
)

func (c *consumer) routing(ctx context.Context, r obj) (any, error) {
	guides := gateway.Guides{Agents: true, AgentsMarkdown: true, LLMSTxt: r["rich"] == true, Tokens: r["counter"] == true}
	switch v := r["counter"].(type) {
	case string:
		guides.CountTokens = func(text string) int { return len(text) + 7 }
	case float64:
		guides.CountTokens = func(string) int { return int(v) }
	}
	name := str(r["siteName"])
	if name == "" {
		name = "Routes"
	}
	server, _ := r["server"].(obj)
	var versions []string
	if r["versions"] != nil {
		versions = stringsOf(r["versions"])
	}
	var agent gateway.AgentOptions
	skills, _ := r["skills"].([]any)
	for _, item := range skills {
		agent.Skills = append(agent.Skills, item.(obj))
	}
	g, err := gateway.New(gateway.Options{Name: name, URL: site, Description: str(r["description"]), BasePath: "/api",
		ServerName: str(server["name"]), Version: str(server["version"]), Instructions: str(r["instructions"]),
		ProtocolVersions: versions, A2A: agent, Guides: guides, Origins: stringsOf(r["origins"]),
		AllowPrivateNetwork: r["private"] == true, Required: true, Keys: []gateway.APIKey{{Key: "read"}}})
	if err != nil {
		return nil, err
	}
	render := func(label string) gateway.Route {
		return func(w http.ResponseWriter, _ *http.Request, _ gateway.Principal) {
			w.Header().Set("X-Renderer", label)
			_, _ = w.Write([]byte(label))
		}
	}
	for _, err := range []error{
		g.Route("GET", "/stock/*", false, render("first")),
		g.Document("/stock/today", false, render("shadowed")),
		g.Document("/notice/", false, render("shared")),
		g.Document("/report", true, render("private")),
		g.Route("ANY", "/v1/*", false, render("any")),
	} {
		if err != nil {
			return nil, err
		}
	}
	var pairs, replies []any
	for _, path := range stringsOf(r["paths"]) {
		pairs = append(pairs, []bool{g.MatchesPath(path), g.IsDocument(path)})
	}
	for _, req := range r["requests"].([]any) {
		res, err := exchange(ctx, g, req.(obj))
		if err != nil {
			return nil, err
		}
		replies = append(replies, res)
	}
	return obj{"paths": pairs, "replies": replies}, nil
}

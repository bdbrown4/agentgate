package main

import (
	"context"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func (c *consumer) guides(_ context.Context, r obj) (any, error) {
	gate, err := gateway.NewApprovalGate(gateway.ApprovalOptions{Store: c.store})
	if err != nil {
		return nil, err
	}
	var data struct {
		Guides     gateway.Guides
		ExtraFacts []gateway.Fact
		Tools      []gateway.Tool
		Minimal    struct {
			Name, Description string
			Links             []gateway.GuideLink
		}
	}
	if err := decodeMarkup(r, &data); err != nil {
		return nil, err
	}
	g, err := gateway.New(gateway.Options{URL: site, Name: str(r["name"]), BasePath: str(r["basePath"]), Description: str(r["description"]),
		Required: r["required"] == true, Keys: []gateway.APIKey{{Key: "test", Scopes: []string{"admin"}}}, Disabled: stringsOf(r["off"]), Guides: data.Guides, Approvals: gate})
	if err != nil {
		return nil, err
	}
	for _, tool := range data.Tools {
		tool.Handle = func(*gateway.Call, obj) (obj, error) { panic("not called") }
		if err := g.Tool(tool); err != nil {
			return nil, err
		}
	}
	d := g.PublicDescription(data.ExtraFacts...)
	var hosted any
	if d.Guides["llmsTxt"] != "" {
		hosted = g.AgentsMarkdown(true)
	}
	names := []string{}
	for _, v := range g.Visible("tools", gateway.Principal{Anonymous: true}) {
		names = append(names, str(v["name"]))
	}
	return obj{"description": d, "visible": names, "page": gateway.RenderAgentsPage(d), "markdown": gateway.RenderAgentsMarkdown(d), "guide": gateway.RenderLLMSTxtGuide(d),
		"hosted": hosted, "minimal": gateway.RenderLLMSTxt(data.Minimal.Name, data.Minimal.Description, data.Minimal.Links)}, nil
}

// Serve the standalone example with PORT and AGENTGATE_PREVIEW_TOKEN set.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

type Object = gateway.Object
type Call = gateway.Call

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8000"
	}
	_, err := strconv.ParseUint(port, 10, 16)
	must(err)
	address := "127.0.0.1:" + port
	url := "http://" + address
	const name = "Example Bakery"
	g, err := gateway.New(gateway.Options{
		Name: name, URL: url, Description: "Pickup quotes for a local bakery.", ServerName: "bakery", Version: "1.0.0",
		Instructions: "Use quote_cart for an estimate. No inventory is held and no payment is taken.",
		Keys:         []gateway.APIKey{{Key: os.Getenv("AGENTGATE_PREVIEW_TOKEN"), Name: "reader", Scopes: []string{"inventory:read"}}},
		Origins:      []string{"https://reader.example"},
		Guides:       gateway.Guides{Agents: true, AgentsMarkdown: true, LLMSTxt: true, Tokens: true, Facts: []gateway.Fact{{Title: "Policy", Body: "Pickup only."}}},
		WebMCP:       gateway.WebMCP{Credentials: "omit", Result: "structured"},
		A2A: gateway.AgentOptions{Public: true, Provider: Object{"organization": name, "url": url}, DocumentationURL: url + "/agents",
			Skills: []Object{{"id": "plan", "name": "Plan pickup", "description": "Check pickup details."}},
			OnMessage: func(*Call, Object) (Object, error) {
				var id [16]byte
				_, err := rand.Read(id[:])
				return Object{"kind": "message", "messageId": hex.EncodeToString(id[:]), "role": "agent", "parts": []Object{{"kind": "text", "text": "Pickup only."}, {"kind": "data", "data": Object{"pickup": true}}}}, err
			}},
	})
	must(err)
	annotations := Object{"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}
	must(g.Tool(gateway.Tool{Name: "quote_cart", Title: "Quote a basket", Description: "Price a basket of sourdough loaves.", Public: true, Annotations: annotations,
		InputSchema: Object{"type": "object", "additionalProperties": false, "required": []string{"quantity"}, "properties": Object{
			"quantity": Object{"type": "integer", "minimum": 1, "maximum": 12}, "sliced": Object{"type": "boolean", "default": false}}},
		OutputSchema: Object{"type": "object", "additionalProperties": false, "required": []string{"totalCents", "currency", "sliced"},
			"properties": Object{"totalCents": Object{"type": "integer"}, "currency": Object{"type": "string"}, "sliced": Object{"type": "boolean"},
				"detail": Object{"type": "string", "x-agentgate-compact": "omit"}}},
		Handle: func(c *Call, args Object) (Object, error) {
			c.Progress(1, 1, "Priced")
			qty := int(args["quantity"].(float64))
			return Object{"content": []Object{{"type": "text", "text": fmt.Sprintf("Estimated total $%d.00.", qty*10)}},
				"structuredContent": Object{"totalCents": qty * 1000, "currency": "USD", "sliced": args["sliced"] == true, "detail": "Pickup only."}}, nil
		}}))
	staff := []string{"inventory:read"}
	must(g.Tool(gateway.Tool{Name: "stock", Description: "Read internal stock.", Scopes: staff, Annotations: annotations,
		InputSchema: Object{"type": "object", "additionalProperties": false},
		Handle: func(*Call, Object) (Object, error) {
			return Object{"content": []Object{{"type": "text", "text": "8 loaves"}}, "structuredContent": Object{"remaining": 8}}, nil
		}}))
	must(g.Resource(gateway.Resource{URI: "bakery://policy", Name: "Pickup policy", MIMEType: "text/plain",
		Read: func(*Call, Object) (Object, error) {
			return Object{"contents": []Object{{"uri": "bakery://policy", "mimeType": "text/plain", "text": "Pickup only."}}}, nil
		}}))
	must(g.Resource(gateway.Resource{URI: "bakery://orders", Name: "Order instructions", MIMEType: "text/plain", Scopes: staff,
		Read: func(*Call, Object) (Object, error) {
			return Object{"contents": []Object{{"uri": "bakery://orders", "text": "Staff only."}}}, nil
		}}))
	plan := gateway.Prompt{Name: "plan", Description: "Plan pickup.", Arguments: []Object{{"name": "day", "required": true}}, Get: func(c *Call, args Object) (Object, error) {
		return Object{"messages": []Object{{"role": "user", "content": Object{"type": "text", "text": "Pickup on " + fmt.Sprint(args["day"])}}}}, nil
	}}
	must(g.Prompt(plan))
	plan.Name = "staff"
	plan.Scopes = staff
	must(g.Prompt(plan))
	home := func(w http.ResponseWriter, r *http.Request, p gateway.Principal) {
		page := gateway.Page{Absolute: true, MarkdownURL: "/index.md"}
		must(g.DiscoveryHeaders(w.Header(), page))
		if r.URL.Path == "/index.md" || gateway.PrefersMarkdown(r.Header.Get("Accept")) {
			gateway.MarkdownPage(w, "# Example Bakery\n\nConnect via MCP at "+url+"/mcp\n\nPickup only.\n", true)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		notice, err := g.AgentNotice(gateway.NoticeOptions{Page: page})
		must(err)
		head, err := g.HeadTags(page)
		must(err)
		fmt.Fprintf(w, `<!doctype html><html><head>%s</head><body>
<h1>Example Bakery</h1><p>Connect via MCP at <a href="/mcp">%s/mcp</a></p>
%s
<a href="/.well-known/mcp-server-card.json">MCP tool card</a>
<a href="/.well-known/agent-card.json">A2A card</a></body></html>`, head, url, notice)
	}
	must(g.Route("GET", "/webmcp.mjs", false, func(w http.ResponseWriter, _ *http.Request, _ gateway.Principal) {
		w.Header().Set("Content-Type", "text/javascript")
		_, _ = w.Write([]byte(gateway.WebMCPLoader()))
	}))
	must(g.Route("GET", "/", false, home))
	must(g.Route("HEAD", "/", false, home))
	must(g.Route("HEAD", "/index.md", false, home))
	must(g.Route("GET", "/index.md", false, home))
	srv := &http.Server{Addr: address, Handler: g, ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(srv.ListenAndServe())
}

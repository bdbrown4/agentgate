package standalone

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

const FileName = "agentgate.config.json"

// Starter represents the data-only intro project. It cannot register code or select upstreams.
type Starter struct {
	site    ag.Options
	tool    string
	auth    string
	skill   bool
	catalog []object
}

func decodeStarter(raw object) (*Starter, error) {
	d := decoder{}
	d.object(raw, "version site auth starterTool a2aSkill catalog")
	d.require(d.positive(raw, "version", 0, 1) == 1)
	info := d.object(raw["site"], "name url description")
	s := &Starter{}
	s.site.Name = d.text(info["name"], 128, nil)
	s.site.URL = d.address(info["url"], true).String()
	if info["description"] != "" {
		s.site.Description = d.optional(info, "description", 1024)
	}
	s.auth, _ = raw["auth"].(string)
	d.require(s.auth == "required" || s.auth == "if-set" || s.auth == "public")
	var valid bool
	s.skill, valid = raw["a2aSkill"].(bool)
	d.require(valid)
	s.tool, _ = raw["starterTool"].(string)
	d.require(s.tool == "none" || s.tool == "echo" || s.tool == "catalog")
	ids := map[string]bool{}
	d.require(raw["catalog"] != nil)
	for _, item := range d.array(raw, "catalog") {
		row := d.object(item, "id name price")
		id := d.text(row["id"], 128, nil)
		d.require(!ids[id])
		ids[id] = true
		d.text(row["name"], 128, nil)
		value, ok := row["price"].(float64)
		d.require(ok && value >= 0 && value <= 1000000000 && value == float64(int(value)))
		s.catalog = append(s.catalog, row)
	}
	if d.err != nil {
		return nil, invalid
	}
	return s, nil
}

// WriteStarter validates all guided answers before creating a new file exclusively.
func WriteStarter(directory, name, url, description, auth, tool string, skill bool) error {
	items := []object{}
	if tool == "catalog" {
		items = []object{
			{"id": "kettle-01", "name": "Stainless kettle", "price": 34}, {"id": "pan-12", "name": "12-inch skillet", "price": 49},
		}
	}
	raw := object{"version": 1, "site": object{"name": name, "url": url, "description": description}, "auth": auth, "starterTool": tool, "a2aSkill": skill, "catalog": items}
	b, err := json.MarshalIndent(raw, "", "  ")
	if err != nil {
		return err
	}
	input, err := jsonwire.StrictObject(b)
	if err != nil {
		return err
	}
	if _, err = decodeStarter(input); err != nil {
		return err
	}
	if err = os.MkdirAll(directory, 0755); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(directory, FileName), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(append(b, '\n'))
	closeErr := f.Close()
	if err != nil {
		return err
	}
	return closeErr
}

func ReadStarter(dir string) (*Starter, error) {
	d := decoder{}
	s, err := decodeStarter(d.file(filepath.Join(dir, FileName)))
	if err != nil || d.err != nil {
		return nil, invalid
	}
	token := ""
	if s.auth != "public" {
		token = os.Getenv("AGENT_API_KEY")
	}
	if token != "" || s.auth == "required" {
		if strings.TrimSpace(token) == "" {
			return nil, invalid
		}
		s.site.Keys = []ag.APIKey{{Name: "default", Key: token, Scopes: s.scopes()}}
		s.site.Required = true
	}
	return s, nil
}

func (s *Starter) scopes() []string {
	if s.auth == "required" {
		return []string{"starter:read"}
	}
	return []string{}
}
func (s *Starter) Protected() bool { return s.site.Required }
func (s *Starter) ToolName() string {
	if s.tool == "catalog" {
		return "search_products"
	}
	if s.tool == "none" {
		return ""
	}
	return s.tool
}
func (s *Starter) Report(out io.Writer) []string {
	auth, access, tools := "no identity source", "public", "none"
	if s.site.Required {
		auth = "1 API key(s): default"
	}
	if s.auth == "required" {
		access = "scopes: starter:read"
	}
	if name := s.ToolName(); name != "" {
		tools = name + " (" + access + ")"
	}
	fmt.Fprintf(out, "site        %s (%s)\ninterfaces  mcp, a2a, llms.txt, ai-catalog\nauth        %s\naccess      explicit tool policies\ntools       %s\n", s.site.Name, s.site.URL, auth, tools)
	var issues []string
	if s.site.Name == "My Company" {
		issues = append(issues, "Replace the placeholder site.name")
	}
	if s.site.URL == "https://example.com" || s.site.URL == "https://www.example.com" {
		issues = append(issues, "Replace the placeholder site.url")
	}
	if s.tool == "none" {
		issues = append(issues, "no MCP tools are registered")
	}
	return issues
}

func (s *Starter) Gateway(host string, port int) (*ag.Gateway, error) {
	o := s.site
	localListener(&o, host, port)
	o.Guides = ag.Guides{Agents: true, AgentsMarkdown: true, LLMSTxt: true, Tokens: true}
	o.WebMCP = ag.WebMCP{Credentials: "omit"}
	if s.skill {
		desc := o.Description
		if desc == "" {
			desc = "Answer questions about the site."
		}
		o.A2A.Skills = []object{{"id": "main", "name": o.Name, "description": desc}}
	}
	o.A2A.OnMessage = func(*ag.Call, object) (object, error) {
		var id [16]byte
		_, err := rand.Read(id[:])
		return object{"kind": "message", "messageId": hex.EncodeToString(id[:]), "role": "agent", "parts": []object{{"kind": "text", "text": "Thanks for the message."}}}, err
	}
	g, err := ag.New(o)
	if err != nil {
		return nil, err
	}
	if name := s.ToolName(); name != "" {
		field, desc := "text", "Return the text it was given."
		if s.tool == "catalog" {
			field = "query"
			desc = "Search the product catalog (read-only)."
		}
		err = g.Tool(ag.Tool{Name: name, Description: desc, Scopes: s.scopes(), Public: s.auth != "required",
			InputSchema: object{"type": "object", "required": []string{field}, "properties": object{field: object{"type": "string"}}},
			Handle: func(_ *ag.Call, args object) (object, error) {
				value := args[field].(string)
				if s.tool == "catalog" {
					var hits []string
					for _, p := range s.catalog {
						title := p["name"].(string)
						if strings.Contains(strings.ToLower(title), strings.ToLower(value)) {
							hits = append(hits, fmt.Sprintf("%s: %s - $%.0f", p["id"], title, p["price"]))
						}
					}
					value = strings.Join(hits, "\n")
					if value == "" {
						value = "No products match."
					}
				}
				return object{"content": []object{{"type": "text", "text": value}}}, nil
			}})
		if err != nil {
			return nil, err
		}
	}
	return g, Home(g, true, true)
}

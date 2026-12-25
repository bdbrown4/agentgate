// Package standalone validates operator declarations before creating a gateway.
package standalone

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
	"github.com/bdbrown4/agentgate/sdks/go/internal/publicnet"
)

const maxBytes = 1 << 20
const sourceFields = "namespace url timeoutMs allowLoopback tokenEnv "

var (
	invalid       = errors.New("invalid standalone configuration")
	control       = regexp.MustCompile("[\\x00-\\x1f\\x7f]")
	envName       = regexp.MustCompile("^AGENTGATE_[A-Z][A-Z0-9_]{0,95}$")
	secretText    = regexp.MustCompile("^[a-zA-Z0-9._~+/-]+={0,2}$")
	scopeText     = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._:-]*$")
	toolText      = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9_.-]*$")
	namespaceText = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9_-]*$")
	cardText      = regexp.MustCompile("^/[a-zA-Z0-9._/-]+$")
	adjacent      = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\\.json$")
	numeric       = regexp.MustCompile("^[0-9.]+$")
)

type object = map[string]any

// Plan holds resolved secrets privately. It can serve only after an online load.
type Plan struct {
	Port       int
	offline    bool
	options    ag.Options
	federation ag.FederationOptions
	tools      []ag.Tool
}

type decoder struct {
	plan                *Plan
	directory           string
	namespaces, secrets map[string]bool
	err                 error
}

// Keep the parser local. The first invalid field prevents all discovery.
func (d *decoder) require(ok bool) {
	if !ok {
		d.err = invalid
	}
}
func (d *decoder) object(v any, allowed string) object {
	fields, ok := v.(object)
	d.require(ok)
	if allowed != "" {
		names := strings.Fields(allowed)
		for name := range fields {
			d.require(slices.Contains(names, name))
		}
	}
	return fields
}
func (d *decoder) text(v any, max int, pattern *regexp.Regexp) string {
	s, ok := v.(string)
	d.require(ok && s != "" && len(utf16.Encode([]rune(s))) <= max && s == strings.TrimSpace(s) && !control.MatchString(s) && (pattern == nil || pattern.MatchString(s)))
	return s
}
func (d *decoder) optional(o object, key string, max int) string {
	if v, ok := o[key]; ok {
		return d.text(v, max, nil)
	}
	return ""
}
func (d *decoder) array(o object, key string) []any {
	v, ok := o[key]
	if !ok {
		return nil
	}
	a, ok := v.([]any)
	if !ok || len(a) > 64 {
		d.require(false)
		return nil
	}
	return a
}
func (d *decoder) positive(o object, key string, defaultN, max int) int {
	raw, ok := o[key]
	if !ok {
		return defaultN
	}
	n, ok := raw.(float64)
	if !ok || n <= 0 || n > float64(max) || float64(int(n)) != n {
		d.require(false)
		return defaultN
	}
	return int(n)
}
func (d *decoder) file(path string) object {
	if d.err != nil {
		return nil
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxBytes {
		d.require(false)
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		d.require(false)
		return nil
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || !os.SameFile(current, info) {
		d.require(false)
		return nil
	}
	b, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || len(b) > maxBytes {
		d.require(false)
		return nil
	}
	v, err := jsonwire.StrictObject(b)
	d.require(err == nil)
	return v
}
func (d *decoder) sibling(raw any) object {
	name := d.text(raw, 125, adjacent)
	if d.err != nil {
		return nil
	}
	return d.file(filepath.Join(d.directory, name))
}
func (d *decoder) credential(raw any) string {
	key := d.text(raw, 128, envName)
	if d.err != nil {
		return ""
	}
	secret := "offline-configuration-validation-" + key
	if !d.plan.offline {
		secret = os.Getenv(key)
	}
	n := len(strings.TrimRight(secret, "="))
	d.require(n >= 32 && n <= 2048 && secretText.MatchString(secret) && !d.secrets[secret])
	d.secrets[secret] = true
	return secret
}
func (d *decoder) address(raw any, site bool) *url.URL {
	val := d.text(raw, 2048, nil)
	u, e := url.Parse(val)
	if e != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(val, "?#\\ ") || strings.ContainsAny(u.Host, "*%") {
		d.require(false)
		return &url.URL{}
	}
	host := strings.ToLower(u.Hostname())
	if u.Port() != "" {
		_, err := strconv.ParseUint(u.Port(), 10, 16)
		d.require(err == nil)
	}
	local := host == "127.0.0.1" || host == "::1"
	d.require(u.Scheme == "https" || u.Scheme == "http" && (local || site && host == "localhost"))
	if site {
		d.require(u.EscapedPath() == "" || u.EscapedPath() == "/")
		u.Path = ""
	} else if u.Scheme == "https" {
		d.require(strings.TrimSuffix(host, ".") != "localhost")
		if ip, err := netip.ParseAddr(host); err == nil {
			d.require(publicnet.Allowed(ip))
		} else {
			d.require(!numeric.MatchString(host))
		}
	}
	return u
}
func (d *decoder) names(o object, key string) []string {
	var a []string
	for _, v := range d.array(o, key) {
		var name string
		if key == "scopes" {
			name = d.text(v, 96, scopeText)
		} else {
			name = d.text(v, 128, nil)
		}
		d.require(!slices.Contains(a, name))
		a = append(a, name)
	}
	d.require(len(a) > 0)
	return a
}
func (d *decoder) access(policy object) ag.FederatedTool {
	_, scoped := policy["scopes"]
	if v, ok := policy["public"]; ok {
		d.require(v == true && !scoped)
		return ag.FederatedTool{Public: true}
	}
	scopes := d.names(policy, "scopes")
	d.require(slices.ContainsFunc(d.plan.options.Keys, func(k ag.APIKey) bool {
		for _, s := range scopes {
			if !slices.Contains(k.Scopes, s) {
				return false
			}
		}
		return true
	}))
	return ag.FederatedTool{Scopes: scopes}
}
func (d *decoder) policies(raw any) map[string]ag.FederatedTool {
	selected := d.object(raw, "")
	if len(selected) < 1 || len(selected) > 128 {
		d.require(false)
		return nil
	}
	result := map[string]ag.FederatedTool{}
	for name, v := range selected {
		d.text(name, 78, toolText)
		policy := d.object(v, "public scopes annotations")
		rule := d.access(policy)
		if hints, ok := policy["annotations"]; ok {
			rule.Annotations = d.object(hints, "readOnlyHint destructiveHint idempotentHint openWorldHint")
			for _, hint := range rule.Annotations {
				_, ok := hint.(bool)
				d.require(ok)
			}
		}
		result[name] = rule
	}
	return result
}
func (d *decoder) source(raw object) ag.FederationSource {
	ns := d.text(raw["namespace"], 48, namespaceText)
	d.require(!d.namespaces[ns] && !strings.Contains(ns, "__"))
	d.namespaces[ns] = true
	u := d.address(raw["url"], false)
	loop := u.Scheme == "http"
	if flag, ok := raw["allowLoopback"]; ok {
		d.require(flag == loop)
	} else {
		d.require(!loop)
	}
	timeout := d.positive(raw, "timeoutMs", 10000, 60000)
	source := ag.FederationSource{Namespace: ns, URL: u.String(), TimeoutMS: &timeout, AllowLoopback: loop}
	if !loop {
		source.Transport = publicnet.Client(0).Transport
	}
	if key, ok := raw["tokenEnv"]; ok {
		token := d.credential(key)
		source.Headers = func(context.Context) (http.Header, error) {
			return http.Header{"Authorization": {"Bearer " + token}}, nil
		}
	}
	return source
}

// Load reads only the supplied file and reviewed sibling files. A validation-only
// plan uses synthetic keys and never reads the environment or probes a server.
func Load(path string, offline bool) (*Plan, error) {
	p := &Plan{offline: offline, Port: 3000}
	d := decoder{plan: p, directory: filepath.Dir(path), namespaces: map[string]bool{}, secrets: map[string]bool{}}
	root := d.object(d.file(path), "version site clients rateLimit instructions mcp a2a openapi")
	d.require(root["version"] == float64(1))
	site := d.object(root["site"], "url name description")
	u := d.address(site["url"], true)
	if u.Port() != "" {
		p.Port, _ = strconv.Atoi(u.Port())
		d.require(p.Port > 0)
	}
	p.options = ag.Options{
		Name: d.text(site["name"], 128, nil), URL: u.String(), Description: d.optional(site, "description", 1024),
		Instructions: d.optional(root, "instructions", 4096), WebMCP: ag.WebMCP{Credentials: "omit"},
		Guides: ag.Guides{Agents: true, AgentsMarkdown: true, LLMSTxt: true, Tokens: true},
	}
	names := map[string]bool{}
	for _, raw := range d.array(root, "clients") {
		client := d.object(raw, "name keyEnv scopes")
		name := d.text(client["name"], 128, nil)
		d.require(!names[name])
		names[name] = true
		p.options.Keys = append(p.options.Keys, ag.APIKey{Name: name, Key: d.credential(client["keyEnv"]), Scopes: d.names(client, "scopes")})
	}
	var limits object
	if v, ok := root["rateLimit"]; ok {
		limits = d.object(v, "max windowMs")
	}
	limit, e := ag.NewRateLimiter(ag.RateLimitOptions{Max: int64(d.positive(limits, "max", 120, 1000000)), Window: time.Duration(d.positive(limits, "windowMs", 60000, 86400000)) * time.Millisecond})
	d.require(e == nil)
	p.options.RateLimit = limit
	for _, v := range d.array(root, "mcp") {
		if _, file := v.(string); file {
			v = d.sibling(v)
		}
		o := d.object(v, sourceFields+"tools protocolVersion")
		version := d.optional(o, "protocolVersion", 10)
		d.require(version == "" || version == "2025-11-25" || version == "2026-07-28")
		p.federation.MCP = append(p.federation.MCP, ag.FederatedMCP{
			FederationSource: d.source(o), ProtocolVersion: version, Tools: d.policies(o["tools"]),
		})
	}
	for _, v := range d.array(root, "a2a") {
		o := d.object(v, sourceFields+"cardUrl skills version public scopes")
		version := d.optional(o, "version", 3)
		d.require(version == "" || version == "0.3" || version == "1.0")
		card := d.optional(o, "cardUrl", 512)
		d.require(card == "" || cardText.MatchString(card) && !strings.HasPrefix(card, "//"))
		access := d.access(o)
		p.federation.A2A = append(p.federation.A2A, ag.FederatedA2A{
			FederationSource: d.source(o), Version: version, Skills: d.names(o, "skills"), CardURL: card, Public: access.Public, Scopes: access.Scopes,
		})
	}
	for _, v := range d.array(root, "openapi") {
		raw := d.object(v, sourceFields+"document operations")
		doc := d.sibling(raw["document"])
		src := d.source(raw)
		selected := d.policies(raw["operations"])
		if d.err != nil {
			return nil, invalid
		}
		for name, rule := range selected {
			tool, e := d.apiTool(doc, src, name, rule)
			if e != nil {
				return nil, e
			}
			p.tools = append(p.tools, tool)
		}
	}
	if d.err != nil || len(d.namespaces) == 0 {
		return nil, invalid
	}
	if len(p.federation.MCP)+len(p.tools) == 0 {
		p.options.Disabled = append(p.options.Disabled, "mcp")
	}
	if len(p.federation.A2A) == 0 {
		p.options.Disabled = append(p.options.Disabled, "a2a")
	}
	if _, err := ag.PlanFederation(p.options, p.federation, ag.FederationReview{Deployment: "connect"}); err != nil {
		return nil, err
	}
	return p, nil
}

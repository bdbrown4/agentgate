// Package standalone validates operator declarations before creating a gateway.
package standalone

import (
	"context"
	"errors"
	"io"
	"maps"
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
	Port         int
	DrainTimeout time.Duration
	offline      bool
	options      ag.Options
	federation   ag.FederationOptions
	tools        []ag.Tool
}

type decoder struct {
	plan                *Plan
	directory           string
	namespaces, secrets map[string]bool
	err                 error
}

// Only messages produced by our validator are suitable for the CLI.
// In particular never interpolate untrusted field values or filesystem errors.
type configMessage string

func (m configMessage) Error() string { return string(m) }

func ConfigMessage(err error) string {
	m, _ := err.(configMessage)
	return string(m)
}

const badFile configMessage = "Expected a regular UTF-8 JSON file up to 1 MiB without duplicate keys"

// Keep the first diagnostic. An invalid field prevents all discovery.
func (d *decoder) require(ok bool, reason ...configMessage) {
	if !ok && d.err == nil {
		d.err = invalid
		if len(reason) > 0 {
			d.err = reason[0]
		}
	}
}
func (d *decoder) object(v any, allowed string) object {
	fields, ok := v.(object)
	d.require(ok, "Expected a configuration object")
	if allowed != "" {
		names := strings.Fields(allowed)
		for name := range fields {
			d.require(slices.Contains(names, name), "Unknown field in configuration")
		}
	}
	return fields
}
func (d *decoder) text(v any, max int, pattern *regexp.Regexp) string {
	s, ok := v.(string)
	d.require(ok && s != "" && len(utf16.Encode([]rune(s))) <= max && s == strings.TrimSpace(s) && !control.MatchString(s) && (pattern == nil || pattern.MatchString(s)), "Expected a valid nonempty text field")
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
		d.require(false, configMessage(key+" must be an array with at most 64 entries"))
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
		d.require(false, configMessage("Invalid "+key))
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
		d.require(false, badFile)
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		d.require(false, badFile)
		return nil
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || !os.SameFile(current, info) {
		d.require(false, badFile)
		return nil
	}
	b, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || len(b) > maxBytes {
		d.require(false, badFile)
		return nil
	}
	v, err := jsonwire.StrictObject(b)
	d.require(err == nil, badFile)
	return v
}
func (d *decoder) sibling(raw any) object {
	name, ok := raw.(string)
	d.require(ok && adjacent.MatchString(name), "Use a sibling .json filename for each source or API document")
	if d.err != nil {
		return nil
	}
	return d.file(filepath.Join(d.directory, name))
}
func (d *decoder) credential(raw any) string {
	key, ok := raw.(string)
	d.require(ok && envName.MatchString(key), "Use an AGENTGATE_ environment variable")
	if d.err != nil {
		return ""
	}
	secret := "offline-configuration-validation-" + key
	if !d.plan.offline {
		secret = os.Getenv(key)
	}
	n := len(strings.TrimRight(secret, "="))
	d.require(n >= 32 && n <= 2048 && secretText.MatchString(secret), configMessage("Missing or invalid credential in "+key))
	d.require(!d.secrets[secret], "Use a different credential for each client and source")
	d.secrets[secret] = true
	return secret
}
func (d *decoder) address(raw any, site bool) *url.URL {
	val := d.text(raw, 2048, nil)
	u, e := url.Parse(val)
	if e != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(val, "?#\\ ") || strings.ContainsAny(u.Host, "*%") {
		d.require(false, "Expected an absolute URL without credentials, query or fragment")
		return &url.URL{}
	}
	host := strings.ToLower(u.Hostname())
	if u.Port() != "" {
		_, err := strconv.ParseUint(u.Port(), 10, 16)
		d.require(err == nil, "Invalid URL port")
	}
	local := host == "127.0.0.1" || host == "::1"
	d.require(u.Scheme == "https" || u.Scheme == "http" && (local || site && host == "localhost"), "Expected HTTPS or a loopback HTTP URL")
	if site {
		d.require(u.EscapedPath() == "" || u.EscapedPath() == "/", "Use a site origin without a path")
		u.Path = ""
	} else if u.Scheme == "https" {
		d.require(strings.TrimSuffix(host, ".") != "localhost", "Expected a public HTTPS address")
		if ip, err := netip.ParseAddr(host); err == nil {
			d.require(publicnet.Allowed(ip), "Expected a public HTTPS address")
		} else {
			d.require(!numeric.MatchString(host), "Expected a public HTTPS address")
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
		d.require(!slices.Contains(a, name), configMessage("Use unique "+key))
		a = append(a, name)
	}
	d.require(len(a) > 0, configMessage("Use a nonempty list of "+key))
	return a
}
func (d *decoder) access(policy object) ag.FederatedTool {
	_, scoped := policy["scopes"]
	if v, ok := policy["public"]; ok {
		d.require(v == true && !scoped, "Choose public: true or a nonempty scopes list")
		return ag.FederatedTool{Public: true}
	}
	d.require(scoped, "Choose public: true or a nonempty scopes list")
	scopes := d.names(policy, "scopes")
	d.require(slices.ContainsFunc(d.plan.options.Keys, func(k ag.APIKey) bool {
		for _, s := range scopes {
			if !slices.Contains(k.Scopes, s) {
				return false
			}
		}
		return true
	}), "No client grants all required scopes")
	return ag.FederatedTool{Scopes: scopes}
}
func (d *decoder) policies(raw any) map[string]ag.FederatedTool {
	selected := d.object(raw, "")
	if len(selected) < 1 || len(selected) > 128 {
		d.require(false, "Select 1 to 128 tools per source")
		return nil
	}
	result := map[string]ag.FederatedTool{}
	for name, v := range selected {
		d.require(len(name) <= 78 && toolText.MatchString(name), "Invalid tool name or operation ID")
		policy := d.object(v, "public scopes annotations")
		rule := d.access(policy)
		if hints, ok := policy["annotations"]; ok {
			rule.Annotations = d.object(hints, "readOnlyHint destructiveHint idempotentHint openWorldHint")
			for _, hint := range rule.Annotations {
				_, ok := hint.(bool)
				d.require(ok, "Expected boolean tool hints")
			}
		}
		result[name] = rule
	}
	return result
}
func (d *decoder) source(raw object) ag.FederationSource {
	ns := d.text(raw["namespace"], 48, namespaceText)
	d.require(!d.namespaces[ns] && !strings.Contains(ns, "__"), "Use a unique namespace without double underscores")
	d.namespaces[ns] = true
	u := d.address(raw["url"], false)
	loop := u.Scheme == "http"
	if flag, ok := raw["allowLoopback"]; ok {
		d.require(flag == loop, "Set allowLoopback to true only for loopback HTTP sources")
	} else {
		d.require(!loop, "Loopback HTTP sources require allowLoopback")
	}
	timeout := d.positive(raw, "timeoutMs", 10000, 60000)
	// Let existing requests finish even when a source has a long timeout.
	d.plan.DrainTimeout = max(d.plan.DrainTimeout, time.Duration(timeout)*time.Millisecond+time.Second)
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
	p := &Plan{offline: offline, Port: 3000, DrainTimeout: 5 * time.Second}
	d := decoder{plan: p, directory: filepath.Dir(path), namespaces: map[string]bool{}, secrets: map[string]bool{}}
	root := d.object(d.file(path), "version site clients rateLimit instructions mcp a2a openapi")
	d.require(root["version"] == float64(1), "Expected Connect configuration version 1")
	site := d.object(root["site"], "url name description")
	u := d.address(site["url"], true)
	if u.Port() != "" {
		port, _ := strconv.Atoi(u.Port())
		d.require(port > 0, "Invalid URL port")
		if !(u.Scheme == "http" && port == 80 || u.Scheme == "https" && port == 443) {
			p.Port = port
		}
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
		d.require(!names[name], "Duplicate client name")
		names[name] = true
		p.options.Keys = append(p.options.Keys, ag.APIKey{Name: name, Key: d.credential(client["keyEnv"]), Scopes: d.names(client, "scopes")})
	}
	var limits object
	if v, ok := root["rateLimit"]; ok {
		limits = d.object(v, "max windowMs trustProxy")
	}
	trust, ok := limits["trustProxy"].(bool)
	if _, present := limits["trustProxy"]; present {
		d.require(ok, "Expected a boolean trustProxy setting")
	}
	limit, e := ag.NewRateLimiter(ag.RateLimitOptions{TrustProxy: trust, Max: int64(d.positive(limits, "max", 120, 1000000)), Window: time.Duration(d.positive(limits, "windowMs", 60000, 86400000)) * time.Millisecond})
	d.require(e == nil)
	p.options.RateLimit = limit
	for _, v := range d.array(root, "mcp") {
		if _, file := v.(string); file {
			v = d.sibling(v)
		}
		o := d.object(v, sourceFields+"tools protocolVersion")
		version := d.optional(o, "protocolVersion", 10)
		d.require(version == "" || version == "2025-11-25" || version == "2026-07-28", "Unsupported MCP revision")
		p.federation.MCP = append(p.federation.MCP, ag.FederatedMCP{
			FederationSource: d.source(o), ProtocolVersion: version, Tools: d.policies(o["tools"]),
		})
	}
	for _, v := range d.array(root, "a2a") {
		o := d.object(v, sourceFields+"cardUrl skills version public scopes")
		version := d.optional(o, "version", 3)
		d.require(version == "" || version == "0.3" || version == "1.0", "Unsupported A2A revision")
		card := d.optional(o, "cardUrl", 512)
		d.require(card == "" || cardText.MatchString(card) && !strings.HasPrefix(card, "//"), "Use a same-origin A2A card path")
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
			return nil, d.err
		}
		for _, name := range slices.Sorted(maps.Keys(selected)) {
			tool, e := d.apiTool(doc, src, name, selected[name])
			if e != nil {
				return nil, configMessage("Check the selected OpenAPI operations, parameters and request bodies")
			}
			p.tools = append(p.tools, tool)
		}
	}
	d.require(len(d.namespaces) > 0, "Configure at least one source")
	if d.err != nil {
		return nil, d.err
	}
	if len(p.federation.MCP)+len(p.tools) == 0 {
		p.options.Disabled = append(p.options.Disabled, "mcp")
	}
	if len(p.federation.A2A) == 0 {
		p.options.Disabled = append(p.options.Disabled, "a2a")
	}
	if _, err := ag.PlanFederation(p.options, p.federation, ag.FederationReview{Deployment: "connect"}); err != nil {
		return nil, configMessage("Check the selected source contracts and access policies")
	}
	return p, nil
}

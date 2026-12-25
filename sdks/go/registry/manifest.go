// Package registry builds and checks public, remote-only MCP listings offline.
package registry

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const SchemaURL = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"

// ServerCardSchemaURL identifies a connection card before registry export.
const ServerCardSchemaURL = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
const fields = "$schema name title description version websiteUrl icons remotes"

var (
	dns         = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
	namePart    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$`)
	versionPart = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]{0,254}$`)
	symbolic    = regexp.MustCompile(`(?i)^latest$|(?:^|\.)x(?:[.+-]|$)`)
	web         = regexp.MustCompile(`^https://([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?(/[a-zA-Z0-9._~!$&'()*+,;=:@%/-]*)?$`)
	local       = regexp.MustCompile(`(?:^|\.)(?:localhost|local|internal|home\.arpa|invalid|onion|lan|localtest\.me|lvh\.me|vcap\.me|nip\.io|sslip\.io|xip\.io|traefik\.me)$`)
	tld         = regexp.MustCompile(`\.[a-z]{2}[^.]*$`)
	sizes       = regexp.MustCompile(`^(?:[0-9]+x[0-9]+|any)$`)
)

func domain(s string) bool {
	if !strings.Contains(s, ".") {
		return false
	}
	for label := range strings.SplitSeq(s, ".") {
		if !dns.MatchString(label) {
			return false
		}
	}
	return true
}

// IsName checks the registry namespace and server segment.
func IsName(s string) bool {
	host, name, _ := strings.Cut(s, "/")
	return len(s) <= 200 && domain(host) && namePart.MatchString(name)
}

type object = map[string]any

func str(v any) string { s, _ := v.(string); return s }
func only(v any, allowed string) (object, bool) {
	data, ok := v.(object)
	if !ok || data == nil {
		return nil, false
	}
	keys := strings.Fields(allowed)
	for k := range data {
		if !slices.Contains(keys, k) {
			return nil, false
		}
	}
	return data, true
}

func label(v any) bool {
	s := str(v)
	if s == "" || !utf8.ValidString(s) || utf8.RuneCountInString(s) > 100 || strings.Trim(strings.TrimSpace(s), "\ufeff") != s {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return false
		}
	}
	return true
}

func coordinate(v any, limit int) (string, string, bool) {
	raw := str(v)
	if len(raw) > limit {
		return "", "", false
	}
	p := web.FindStringSubmatch(raw)
	if p == nil {
		return "", "", false
	}
	host := strings.ToLower(p[1])
	if len(host) > 253 || !domain(host) || !tld.MatchString(host) || local.MatchString(host) {
		return "", "", false
	}
	port := 443
	if p[2] != "" {
		port, _ = strconv.Atoi(p[2])
		if port < 1 || port > 65535 {
			return "", "", false
		}
	}
	for i := 0; i < len(p[3]); i++ {
		if p[3][i] != '%' {
			continue
		}
		if i+3 > len(p[3]) {
			return "", "", false
		}
		n, err := strconv.ParseUint(p[3][i+1:i+3], 16, 8)
		if err != nil || n == 123 || n == 125 {
			return "", "", false
		}
		i += 2
	}
	// Preserve repeated slashes and escape casing when comparing URL paths.
	segments := strings.Split(strings.TrimPrefix(p[3], "/"), "/")
	parts := []string{}
	for i, part := range segments {
		dot := strings.ReplaceAll(strings.ReplaceAll(part, "%2E", "."), "%2e", ".")
		if dot != "." && dot != ".." {
			parts = append(parts, part)
			continue
		}
		if dot == ".." && len(parts) > 0 {
			parts = parts[:len(parts)-1]
		}
		if i == len(segments)-1 {
			parts = append(parts, "")
		}
	}
	return host, host + ":" + strconv.Itoa(port) + "/" + strings.Join(parts, "/"), true
}

func checkIcon(v any, i int) error {
	prefix := fmt.Sprintf("icons[%d]", i)
	m, ok := only(v, "src mimeType sizes theme")
	if !ok {
		return errors.New(prefix + " must be an icon with supported fields")
	}
	if _, _, ok := coordinate(m["src"], 255); !ok {
		return errors.New(prefix + ".src must be a fixed public HTTPS URL")
	}
	if t, ok := m["mimeType"]; ok && !slices.Contains([]string{"image/png", "image/jpeg", "image/jpg", "image/svg+xml", "image/webp"}, str(t)) {
		return errors.New(prefix + ".mimeType must be a supported image type")
	}
	if t, ok := m["theme"]; ok && t != "light" && t != "dark" {
		return errors.New(prefix + ".theme must be light or dark")
	}
	if v, ok := m["sizes"]; ok {
		a, ok := v.([]any)
		if !ok {
			return errors.New(prefix + ".sizes must be an array")
		}
		for _, dim := range a {
			if len(str(dim)) > 4096 || !sizes.MatchString(str(dim)) {
				return errors.New(prefix + ".sizes must use WxH or any")
			}
		}
	}
	return nil
}

func parse(value any, card bool) (object, error) {
	// Materialize typed slices as plain JSON and detach the projected output.
	raw, err := json.Marshal(value)
	var doc any
	if err != nil || json.Unmarshal(raw, &doc) != nil {
		return nil, errors.New("invalid JSON document")
	}
	schema, keys, endpoints := SchemaURL, fields, "type url"
	if card {
		schema = ServerCardSchemaURL
		keys += " capabilities protocolVersion supportedProtocolVersions transport"
		endpoints += " supportedProtocolVersions"
	}
	m, ok := only(doc, keys)
	if !ok || m["$schema"] != schema {
		return nil, errors.New("unsupported document fields or $schema")
	}
	if !IsName(str(m["name"])) {
		return nil, errors.New("name must identify a server in a reverse-DNS namespace")
	}
	version := str(m["version"])
	if !versionPart.MatchString(version) || symbolic.MatchString(version) {
		return nil, errors.New("version must be a specific release")
	}
	remotes, ok := m["remotes"].([]any)
	if !ok || len(remotes) == 0 {
		return nil, errors.New("remotes must contain at least one public endpoint")
	}
	if !label(m["description"]) {
		return nil, errors.New("description must be a single line of 1–100 characters")
	}
	out := object{"$schema": SchemaURL, "name": m["name"], "description": m["description"], "version": version}
	urls, hosts := map[string]bool{}, map[string]bool{}
	for i, raw := range remotes {
		remote, ok := only(raw, endpoints)
		if !ok || remote["type"] != "sse" && remote["type"] != "streamable-http" {
			return nil, fmt.Errorf("remotes[%d] must have supported fields and type", i)
		}
		host, endpoint, ok := coordinate(remote["url"], 4096)
		if !ok {
			return nil, fmt.Errorf("remotes[%d].url must be a fixed public HTTPS URL", i)
		}
		if urls[endpoint] {
			return nil, fmt.Errorf("remotes[%d] repeats an endpoint", i)
		}
		urls[endpoint], hosts[host] = true, true
		delete(remote, "supportedProtocolVersions")
	}
	if len(hosts) > 32 {
		return nil, errors.New("remotes exceed the 32-host registry limit")
	}
	out["remotes"] = remotes
	if t, exists := m["transport"]; exists {
		tr, ok := only(t, "type url")
		if !ok || !slices.ContainsFunc(remotes, func(r any) bool { item := r.(object); return tr["type"] == item["type"] && tr["url"] == item["url"] }) {
			return nil, errors.New("transport must match a listed remote")
		}
	}
	if t, exists := m["title"]; exists {
		if !label(t) {
			return nil, errors.New("title must be a single line of 1–100 characters")
		}
		out["title"] = t
	}
	if w, exists := m["websiteUrl"]; exists {
		if _, _, ok := coordinate(w, 4096); !ok {
			return nil, errors.New("websiteUrl must be a fixed public HTTPS URL")
		}
		out["websiteUrl"] = w
	}
	if v, exists := m["icons"]; exists {
		icons, ok := v.([]any)
		if !ok {
			return nil, errors.New("icons must be an array")
		}
		for i, icon := range icons {
			if err := checkIcon(icon, i); err != nil {
				return nil, err
			}
		}
		out["icons"] = icons
	}
	encoded, err := json.Marshal(out)
	if err != nil || len(encoded) > 128*1024 {
		return nil, errors.New("server.json exceeds the 128 KiB registry limit")
	}
	return out, nil
}

// BuildManifest converts an MCP v1 card into an independent listing.
func BuildManifest(card any) (map[string]any, error) { return parse(card, true) }

// ValidateManifest checks the fixed HTTPS profile without resolving any names.
func ValidateManifest(doc any) error { _, err := parse(doc, false); return err }

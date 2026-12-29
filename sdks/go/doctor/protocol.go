package doctor

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

type transport interface {
	send(envelope object, version string) (object, error)
	sessionID() string
}

type rpc struct {
	wire    transport
	version string
	id      int
}

func legacyOffered(value any) bool {
	compatible := false
	for _, v := range arr(value) {
		version := str(v)
		if !nonblank(v) || version >= modern {
			return false
		}
		compatible = compatible || slices.Contains(revisions, version)
	}
	return compatible
}

func unpack(v any, id int) (object, error) {
	m := obj(v)
	if m["jsonrpc"] != "2.0" {
		return nil, errProtocol
	}
	if has(m, "method") || m["id"] != float64(id) {
		return nil, nil
	}
	if has(m, "error") {
		if has(m, "result") || obj(m["error"]) == nil {
			return nil, errProtocol
		}
		rpcError := obj(m["error"])
		if !integer(rpcError["code"]) || !hasString(rpcError, "message") {
			return nil, errProtocol
		}
		// Only handshake interprets this signal as a retry. Explicit
		// version rejections must list a compatible older revision.
		if rpcError["code"] != float64(-32022) || legacyOffered(obj(rpcError["data"])["supported"]) {
			return nil, errLegacy
		}
		return nil, errProtocol
	}
	out := obj(m["result"])
	if out == nil {
		return nil, errProtocol
	}
	return out, nil
}

func (p *rpc) request(method string, params object) (object, error) {
	p.id++
	if method == "server/discover" || p.version == modern {
		params["_meta"] = object{"io.modelcontextprotocol/protocolVersion": modern, "io.modelcontextprotocol/clientCapabilities": object{}}
	}
	return p.wire.send(object{"jsonrpc": "2.0", "id": p.id, "method": method, "params": params}, p.version)
}

func (p *rpc) handshake(legacy bool) (object, error) {
	var info object
	var err error
	if !legacy {
		info, err = p.request("server/discover", object{})
		if err != nil && !errors.Is(err, errLegacy) && !errors.Is(err, errTimeout) {
			return nil, err
		}
	}
	if info == nil || legacyOffered(info["supportedVersions"]) {
		info, err = p.request("initialize", object{"protocolVersion": revisions[0], "capabilities": object{}, "clientInfo": object{"name": "agentgate-doctor-go", "version": Version}})
		if err != nil {
			return nil, err
		}
		p.version = str(info["protocolVersion"])
		if !slices.Contains(revisions, p.version) {
			return nil, errProtocol
		}
	} else {
		versions := arr(info["supportedVersions"])
		if !slices.Contains(versions, any(modern)) || slices.ContainsFunc(versions, func(v any) bool { return !nonblank(v) }) ||
			has(info, "protocolVersion") && info["protocolVersion"] != modern || has(info, "resultType") && info["resultType"] != "complete" {
			return nil, errProtocol
		}
		p.version = modern
	}
	caps := obj(info["capabilities"])
	if caps == nil || has(caps, "tools") && obj(caps["tools"]) == nil || has(info, "_meta") && obj(info["_meta"]) == nil || has(info, "instructions") && !hasString(info, "instructions") {
		return nil, errProtocol
	}
	server, ok := info["serverInfo"]
	if !ok {
		server, ok = obj(info["_meta"])["io.modelcontextprotocol/serverInfo"]
	}
	if (ok || p.version != modern) && (!nonblank(obj(server)["name"]) || !hasString(obj(server), "version")) {
		return nil, errProtocol
	}
	if p.version != modern {
		_, err = p.wire.send(object{"jsonrpc": "2.0", "method": "notifications/initialized"}, p.version)
		if err != nil {
			return nil, err
		}
	}
	return info, nil
}

func (p *rpc) list() ([]any, error) {
	params := object{}
	seen := map[string]bool{}
	var raw []any
	for range 20 {
		out, err := p.request("tools/list", params)
		if err != nil {
			return nil, err
		}
		chunk := arr(out["tools"])
		if chunk == nil || len(raw)+len(chunk) > 4096 || has(out, "resultType") && out["resultType"] != "complete" {
			return nil, errProtocol
		}
		if p.version == modern && (!integer(out["ttlMs"]) || out["ttlMs"].(float64) < 0 || (out["cacheScope"] != "public" && out["cacheScope"] != "private")) {
			return nil, errProtocol
		}
		raw = append(raw, chunk...)
		if !has(out, "nextCursor") {
			return raw, nil
		}
		c := str(out["nextCursor"])
		if c == "" || len(c) > 4096 || seen[c] {
			return nil, errProtocol
		}
		params["cursor"] = c
		seen[c] = true
	}
	return nil, errProtocol
}

func inspectTools(r *Report, raw []any, info object, v string, expected []string) (map[string]object, error) {
	tools := map[string]object{}
	badSchema, badDesc, missingDesc, invalid, conflict, badName, legacyName := false, false, false, false, false, false, false
	read, other := 0, 0
	names := []string{}
	for _, x := range raw {
		t := obj(x)
		name := str(t["name"])
		valid := name != "" && strings.IndexFunc(name, func(r rune) bool {
			return unicode.IsSpace(r) || unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r)
		}) < 0
		if r.Transport == "stdio" {
			valid = toolName.MatchString(name)
		}
		if !valid || tools[name] != nil {
			badName = true
			continue
		}
		tools[name] = t
		names = append(names, name)
		legacyName = legacyName || strings.ContainsAny(name, "/:")
		for _, key := range []string{"inputSchema", "outputSchema"} {
			if key == "outputSchema" && !has(t, key) {
				continue
			}
			if !validSchema(t[key], false) || (key == "inputSchema" || v != modern) && obj(t[key])["type"] != "object" {
				badSchema = true
			}
		}
		if has(t, "description") && !hasString(t, "description") || has(t, "title") && !hasString(t, "title") {
			badDesc = true
		}
		missingDesc = missingDesc || !nonblank(t["description"])
		h := obj(t["annotations"])
		if has(t, "annotations") && h == nil || has(h, "title") && !hasString(h, "title") {
			invalid = true
		}
		marked := false
		for _, key := range []string{"readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"} {
			if x, exists := h[key]; exists {
				marked = true
				if _, ok := x.(bool); !ok {
					invalid = true
				}
			}
		}
		if h["readOnlyHint"] == true {
			read++
			conflict = conflict || h["destructiveHint"] == true
		} else if marked {
			other++
		}
	}
	if r.Transport != "stdio" && (badName || badSchema || badDesc || invalid) {
		return nil, errProtocol
	}
	r.Tools = Inventory{len(names), names}
	listStatus := result(r.Transport != "stdio" || !legacyName, "warn")
	if badName {
		listStatus = "fail"
	}
	r.add("mcp.tools-list", listStatus, fmt.Sprintf("%d tools", len(names)))
	if len(names) > 0 && r.Transport == "stdio" {
		r.add("mcp.schemas", result(!badSchema, "fail"), "")
		desc := result(!missingDesc, "warn")
		if badDesc {
			desc = "fail"
		}
		r.add("mcp.descriptions", desc, "")
		hints := result(!conflict, "warn")
		if invalid {
			hints = "fail"
		}
		r.add("mcp.annotations", hints, fmt.Sprintf("%d marked read-only, %d with other hints, %d using MCP defaults", read, other, len(names)-read-other))
	}
	if eligible, ok := compactGuidance(tools, str(info["instructions"])); eligible {
		r.add("mcp.compact-guidance", result(ok, "warn"), "")
	}
	if len(expected) > 0 {
		r.add("mcp.expected-tools", result(!slices.ContainsFunc(expected, func(s string) bool { return tools[s] == nil }), "fail"), "")
	}
	return tools, nil
}

func inspectMCP(r *Report, p *rpc, expected []string, legacy bool, cases []testCase) map[string]object {
	var quality *SearchQuality
	if len(cases) > 0 && has(cases[0].expect, "search") {
		quality = newQuality(len(cases))
		r.Assessments = object{"searchQuality": quality}
	}
	defer func() {
		for i := r.ToolCalls + 1; i <= len(cases); i++ {
			r.add(fmt.Sprintf("mcp.case.%d", i), "skip", "")
		}
	}()
	stage := "mcp.handshake"
	fail := func(err error) {
		if errors.Is(err, errTransport) || errors.Is(err, errTimeout) {
			r.Incomplete = true
			r.add(stage, "fail", errTransport.Error())
		} else {
			r.add(stage, "fail", errProtocol.Error())
		}
	}
	info, err := p.handshake(legacy)
	if err != nil {
		fail(err)
		return nil
	}
	method := "initialize"
	if p.version == modern {
		method = "server/discover"
	}
	r.Handshake = object{"method": method, "protocolVersion": p.version}
	if r.Transport != "stdio" {
		r.Handshake["session"] = p.wire.sessionID() != ""
		server := obj(info["serverInfo"])
		if server == nil {
			server = obj(obj(info["_meta"])["io.modelcontextprotocol/serverInfo"])
		}
		if name, ok := server["name"].(string); ok && utf8.RuneCountInString(name) <= 128 && strings.IndexFunc(name, func(c rune) bool { return !unicode.IsPrint(c) }) == -1 {
			r.Handshake["serverName"] = name
		}
	}
	r.add(stage, "pass", p.version)
	stage = "mcp.tools-list"
	if !has(obj(info["capabilities"]), "tools") {
		r.add(stage, "skip", "No tools capability")
		if len(expected)+len(cases) > 0 {
			r.add("mcp.expected-tools", "fail", "")
		}
		return map[string]object{}
	}
	raw, err := p.list()
	if err != nil {
		fail(err)
		return nil
	}
	tools, err := inspectTools(r, raw, info, p.version, expected)
	if err != nil {
		fail(err)
		return nil
	}
	if h, ok := p.wire.(*site); ok && h.contract != nil {
		h.contract.tools = tools
		h.contract.info = info
	}
	if len(cases) == 0 || !r.OK {
		return tools
	}
	for _, c := range cases {
		hints := obj(tools[c.name]["annotations"])
		if quality != nil && (hints["readOnlyHint"] != true || hints["destructiveHint"] == true) {
			r.add("mcp.preflight", "fail", "Search cases require an explicitly read-only tool without a destructive hint")
			return tools
		}
		if tools[c.name] == nil || !accepts(tools[c.name]["inputSchema"], c.args) {
			r.add("mcp.preflight", "fail", "No calls sent")
			return tools
		}
	}
	for i, c := range cases {
		stage = fmt.Sprintf("mcp.case.%d", i+1)
		r.ToolCalls++
		response, e := p.request("tools/call", object{"name": c.name, "arguments": c.args})
		if e != nil {
			fail(e)
			break
		}
		if !matches(response, c.expect, p.version == modern) {
			r.add(stage, "fail", "Result mismatch or tool error")
			break
		}
		if quality != nil {
			row, valid := quality.scoreLocal(obj(c.expect["search"]), response["structuredContent"])
			if !valid {
				r.add(stage, "fail", "Invalid search results")
				break
			}
			if len(row.Issues) > 0 {
				r.add(stage, "fail", strings.Join(row.Issues, ", "))
				continue
			}
		}
		r.add(stage, "pass", "Expectations matched")
	}
	return tools
}

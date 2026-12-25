package gateway

import (
	"context"
	"maps"
	"slices"
	"time"
)

type fedRequest func(string, Object) (Object, error)

func fedHint(key string) bool {
	switch key {
	case "readOnlyHint", "openWorldHint", "destructiveHint", "idempotentHint":
		return true
	}
	return false
}

// Isolate the legacy session used for discovery from each call and each caller.
func (s *fedSource) connection(ctx context.Context, startup bool, run func(fedRequest) error) error {
	if s.version == Current {
		return run(func(method string, p Object) (Object, error) {
			h := map[string]string{"mcp-method": method, "mcp-protocol-version": Current}
			if method == "tools/call" {
				name := str(p["name"])
				h["mcp-name"] = mcpFieldValue(name)
				for _, param := range s.parameters[name] {
					if err := param.write(h, obj(p["arguments"])); err != nil {
						return nil, err
					}
				}
			}
			p["_meta"] = Object{"io.modelcontextprotocol/protocolVersion": Current, "io.modelcontextprotocol/clientCapabilities": Object{}}
			value, _, err := s.exchange(ctx, method, p, h)
			return value, err
		})
	}
	value, headers, err := s.exchange(ctx, "initialize", Object{"protocolVersion": "2025-11-25", "capabilities": Object{}, "clientInfo": Object{"name": "agentgate", "version": sdkVersion}}, nil)
	if err != nil {
		return err
	}
	h := map[string]string{}
	if session := headers.Get("mcp-session-id"); session != "" {
		h["mcp-session-id"] = session
		defer func() { go s.exchange(context.Background(), "close", nil, h) }()
	}
	v := str(value["protocolVersion"])
	if !slices.Contains(Versions(), v) || v == Current {
		return invalidFederation
	}
	if startup {
		s.versionSeen(v, obj(value["serverInfo"])["version"], true)
	}
	h["mcp-protocol-version"] = v
	if _, _, err = s.exchange(ctx, "notifications/initialized", Object{}, h); err != nil {
		return err
	}
	return run(func(method string, p Object) (Object, error) {
		value, _, err := s.exchange(ctx, method, p, h)
		return value, err
	})
}
func fedDescriptor(raw Object) (Object, error) {
	entry := Object{}
	for _, key := range []string{"inputSchema", "outputSchema"} {
		if key == "outputSchema" && !has(raw, key) {
			continue
		}
		schema := obj(raw[key])
		if schema["type"] != "object" || has(schema, "~standard") {
			return nil, invalidFederation
		}
		if key == "outputSchema" {
			// Validate and strip projection markers. Do not accept remote transforms.
			if _, err := compact(Object{"inputSchema": Object{"type": "object"}, "outputSchema": schema}); err != nil {
				return nil, err
			}
		}
		entry[key] = schema
	}
	if a, ok := raw["annotations"]; ok {
		if obj(a) == nil {
			return nil, invalidFederation
		}
		for key, x := range obj(a) {
			if _, valid := x.(bool); fedHint(key) && !valid {
				return nil, invalidFederation
			}
		}
	}
	for key, limit := range map[string]int{"title": 256, "description": 2048} {
		if v, ok := raw[key].(string); ok {
			entry[key] = cleanMetadata(v, limit)
		}
	}
	return entry, nil
}
func (s *fedSource) discoverTools(request fedRequest, selected map[string]Object) error {
	if s.version == Current {
		info, err := request("server/discover", Object{})
		if err != nil || !slices.Contains(asStrings(info["supportedVersions"]), Current) {
			return invalidFederation
		}
		server := obj(obj(info["_meta"])["io.modelcontextprotocol/serverInfo"])
		if server == nil {
			server = obj(info["serverInfo"])
		}
		s.versionSeen(Current, server["version"], false)
	}
	seen := map[string]bool{}
	query := Object{}
	for range 20 {
		page, err := request("tools/list", query)
		items, ok := page["tools"].([]any)
		if err != nil || !ok {
			return invalidFederation
		}
		for _, v := range items {
			item := obj(v)
			name, ok := item["name"].(string)
			if !ok {
				return invalidFederation
			}
			if _, chosen := s.tools[name]; !chosen {
				continue
			}
			if selected[name] != nil {
				return invalidFederation
			}
			selected[name], err = fedDescriptor(item)
			if err != nil {
				return err
			}
		}
		if !has(page, "nextCursor") {
			return nil
		}
		cursor := str(page["nextCursor"])
		if cursor == "" || seen[cursor] {
			return invalidFederation
		}
		seen[cursor] = true
		query = Object{"cursor": cursor}
	}
	return invalidFederation
}
func (s *fedSource) toolCall(name string) Handler {
	return func(call *Call, args Object) (Object, error) {
		var result Object
		err := s.connection(call, false, func(request fedRequest) error {
			r, err := request("tools/call", Object{"name": name, "arguments": args})
			parts, ok := r["content"].([]any)
			if err != nil || !ok || has(r, "error") || has(r, "isError") && r["isError"] != false ||
				has(r, "resultType") && r["resultType"] != "complete" {
				return invalidFederation
			}
			for _, item := range parts {
				if _, ok := obj(item)["type"].(string); !ok {
					return invalidFederation
				}
			}
			result = Object{"content": parts}
			if has(r, "structuredContent") {
				if obj(r["structuredContent"]) == nil {
					return invalidFederation
				}
				result["structuredContent"] = r["structuredContent"]
			}
			return nil
		})
		if err != nil {
			return failure("The upstream MCP tool could not complete the request."), nil
		}
		return result, nil
	}
}
func (s *fedSource) importTools(parent context.Context) ([]Tool, error) {
	limit := 30 * time.Second
	if s.timeout > 0 {
		limit = s.limit()
	}
	ctx, cancel := context.WithTimeout(parent, limit)
	defer cancel()
	selected := map[string]Object{}
	if err := s.connection(ctx, true, func(request fedRequest) error { return s.discoverTools(request, selected) }); err != nil {
		return nil, err
	}
	var tools []Tool
	var descriptors []Object
	s.parameters = make(map[string][]mcpParam)
	for _, key := range slices.Sorted(maps.Keys(s.tools)) {
		p := s.tools[key]
		desc := selected[key]
		if desc == nil {
			return nil, invalidFederation
		}
		if s.version == Current {
			fields, err := mcpParams(obj(desc["inputSchema"]))
			if err != nil {
				return nil, err
			}
			s.parameters[key] = fields
		}
		name := s.Namespace + "__" + key
		desc["name"] = name
		descriptors = append(descriptors, desc)
		tools = append(tools, Tool{Name: name, Title: str(desc["title"]), Description: str(desc["description"]),
			Public: p.Public, Scopes: p.Scopes, RequiresApproval: p.RequiresApproval, Annotations: p.Annotations, TimeoutMS: s.timeout,
			InputSchema: obj(desc["inputSchema"]), OutputSchema: obj(desc["outputSchema"]), Handle: s.toolCall(key)})
	}
	s.contract(descriptors)
	return tools, nil
}

// Package connect serves private Go tools for AgentGate using the official MCP Go SDK.
// For in-process public endpoints import github.com/bdbrown4/agentgate/sdks/go/gateway.
// For independent website and stdio checks import github.com/bdbrown4/agentgate/sdks/go/doctor.
// Register tools at startup. Source and Handler seal the registry.
package connect

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/bdbrown4/agentgate/sdks/go/internal/release"
	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var (
	namespaceRE = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$")
	toolRE      = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9_.-]{0,77}$")
	scopeRE     = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$")
	envRE       = regexp.MustCompile("^AGENTGATE_[A-Z][A-Z0-9_]{0,95}$")
	tokenRE     = regexp.MustCompile("^[A-Za-z0-9._~+/-]+={0,2}$")
)

// Policy requires either Public or one or more Scopes. ReadOnly adds a hint, never permission.
type Policy struct {
	Public   bool
	Scopes   []string
	ReadOnly bool
}

type declaration struct {
	Public      bool            `json:"public,omitempty"`
	Scopes      []string        `json:"scopes,omitempty"`
	Annotations map[string]bool `json:"annotations,omitempty"`
}

func (p Policy) declaration() (declaration, error) {
	if p.Public == (p.Scopes != nil) || (!p.Public && len(p.Scopes) == 0) || len(p.Scopes) > 64 {
		return declaration{}, errors.New("connect: choose Public or nonempty Scopes")
	}
	rule := declaration{Public: p.Public, Scopes: slices.Clone(p.Scopes)}
	for i, scope := range rule.Scopes {
		if !scopeRE.MatchString(scope) || slices.Contains(rule.Scopes[:i], scope) {
			return declaration{}, errors.New("connect: invalid or duplicate scope")
		}
	}
	if p.ReadOnly {
		rule.Annotations = map[string]bool{"readOnlyHint": true}
	}
	return rule, nil
}

// Server owns a private endpoint and an operator-reviewed gateway source.
type Server struct {
	mu                  sync.Mutex
	namespace, tokenEnv string
	server              *mcp.Server
	tools               map[string]declaration
	sealed              bool
}

// New creates a registry. The token is read only when Handler is called.
func New(namespace, tokenEnv string) (*Server, error) {
	if !namespaceRE.MatchString(namespace) || strings.Contains(namespace, "__") || !envRE.MatchString(tokenEnv) {
		return nil, errors.New("connect: invalid namespace or AGENTGATE_ environment variable name")
	}
	return &Server{namespace: namespace, tokenEnv: tokenEnv, tools: map[string]declaration{},
		server: mcp.NewServer(&mcp.Implementation{Name: namespace, Version: release.Version}, nil)}, nil
}

// AddTool infers schemas from structs or maps. The context propagates cancellation.
func AddTool[In, Out any](s *Server, name, description string, policy Policy,
	fn func(context.Context, In) (Out, error)) error {
	return addTool(s, name, description, policy, nil, fn)
}

// AddToolWithInputSchema lets a host publish constraints, such as quantity
// bounds, that cannot be inferred from a struct. Supply an object schema
// matching In. The MCP SDK validates the arguments before invoking fn.
func AddToolWithInputSchema[In, Out any](s *Server, name, description string, policy Policy,
	schema *jsonschema.Schema, fn func(context.Context, In) (Out, error)) error {
	if schema == nil || schema.Type != "object" {
		return errors.New("connect: expected an object input schema")
	}
	return addTool(s, name, description, policy, schema, fn)
}

func addTool[In, Out any](s *Server, name, description string, policy Policy, schema *jsonschema.Schema,
	fn func(context.Context, In) (Out, error)) (err error) {
	if s == nil || fn == nil || !toolRE.MatchString(name) {
		return errors.New("connect: invalid server, name or function")
	}
	for _, t := range []reflect.Type{reflect.TypeFor[In](), reflect.TypeFor[Out]()} {
		if t.Kind() != reflect.Struct && !(t.Kind() == reflect.Map && t.Key().Kind() == reflect.String) {
			return errors.New("connect: use a struct or string-keyed map for inputs and outputs")
		}
	}
	rule, err := policy.declaration()
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.tools[name]; exists || len(s.tools) >= 128 || s.sealed {
		return errors.New("connect: duplicate, excess or late tool")
	}
	// The SDK panics on unsupported inferred schemas. Keep registration errors explicit.
	defer func() {
		if recover() != nil {
			err = errors.New("connect: cannot infer MCP schema for " + name)
		}
	}()
	tool := &mcp.Tool{Name: name, Description: description}
	if schema != nil {
		tool.InputSchema = schema
	}
	mcp.AddTool(s.server, tool,
		func(ctx context.Context, _ *mcp.CallToolRequest, in In) (*mcp.CallToolResult, Out, error) {
			out, err := fn(ctx, in)
			return nil, out, err
		})
	s.tools[name] = rule
	return nil
}

func (s *Server) seal() error {
	if len(s.tools) == 0 {
		return errors.New("connect: register a tool first")
	}
	s.sealed = true
	return nil
}

// Source exports a loopback MCP source as JSON, without reading credentials.
func (s *Server) Source(port int) ([]byte, error) {
	if port < 1 || port > 65535 {
		return nil, errors.New("connect: invalid port")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.seal(); err != nil {
		return nil, err
	}
	return json.MarshalIndent(map[string]any{
		"namespace": s.namespace, "tokenEnv": s.tokenEnv, "tools": s.tools,
		"allowLoopback": true, "url": fmt.Sprintf("http://127.0.0.1:%d/mcp", port),
	}, "", "  ")
}

// Handler returns a stateless MCP handler to mount at /mcp on a private listener.
// The service credential authorizes all registered tools. AgentGate enforces caller scopes.
func (s *Server) Handler() (http.Handler, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := os.Getenv(s.tokenEnv)
	core := strings.TrimRight(key, "=")
	if len(core) < 32 || len(core) > 2048 || !tokenRE.MatchString(key) {
		return nil, errors.New("connect: missing or invalid service credential")
	}
	if err := s.seal(); err != nil {
		return nil, err
	}
	auth := []byte("Bearer " + key)
	transport := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return s.server },
		&mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true, MaxRequestBodyBytes: 4 << 20})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(r.Header.Values("Origin")) != 0 {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		values := r.Header.Values("Authorization")
		if len(values) != 1 || subtle.ConstantTimeCompare([]byte(values[0]), auth) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		transport.ServeHTTP(w, r)
	}), nil
}

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/internal/standalone"
)

func writeStarter(directory string, guided bool) error {
	name, url, description := "My Company", "https://example.com", "What we do, in one line."
	auth, tool, skill := "if-set", "catalog", false
	if guided {
		input := bufio.NewScanner(os.Stdin)
		ask := func(label, fallback string) string {
			fmt.Print(label)
			if fallback != "" {
				fmt.Printf(" (%s)", fallback)
			}
			fmt.Print(": ")
			if input.Scan() {
				if line := strings.TrimSpace(input.Text()); line != "" {
					return line
				}
			}
			return fallback
		}
		name = ask("What is your site or product called?", name)
		url = ask("What is its public URL?", url)
		description = ask("One line describing what agents can do here", "")
		auth = "public"
		if strings.HasPrefix(strings.ToLower(ask("Require an API key for MCP and A2A?", "y")), "y") {
			auth = "required"
		}
		switch strings.ToLower(ask("Choose catalog, echo or none", "catalog"))[0] {
		case 'e':
			tool = "echo"
		case 'n':
			tool = "none"
		}
		skill = strings.HasPrefix(strings.ToLower(ask("Also expose an A2A skill?", "n")), "y")
		if e := input.Err(); e != nil {
			return e
		}
	}
	if err := standalone.WriteStarter(directory, name, url, description, auth, tool, skill); err != nil {
		return err
	}
	fmt.Println("Created", standalone.FileName)
	if auth == "required" {
		fmt.Println("Set AGENT_API_KEY before running check.")
	}
	fmt.Println("Run agentgate-doctor-go check in that directory.")
	return nil
}

func starterCommand(command string, args []string) int {
	fail := func() int {
		fmt.Fprintln(os.Stderr, "Check the directory, portable declaration, AGENT_API_KEY for protected starters, and listen address.")
		return 1
	}
	dir, host, port := "", "127.0.0.1", 3000
	guided := false
	seen := map[string]bool{}
	for i := 0; i < len(args); i++ {
		flag := args[i]
		if seen[flag] {
			return fail()
		}
		seen[flag] = true
		switch flag {
		case "-h", "--help":
			fmt.Println(usage)
			return 0
		case "--portable":
		case "--guided", "-g":
			if command != "init" {
				return fail()
			}
			guided = true
		case "--host", "--port":
			i++
			if i >= len(args) || command != "serve" {
				return fail()
			}
			if flag == "--host" {
				ip := net.ParseIP(args[i])
				if ip == nil {
					return fail()
				}
				host = ip.String()
			} else {
				n, e := strconv.Atoi(args[i])
				if e != nil || n < 1 || n > 65535 {
					return fail()
				}
				port = n
			}
		default:
			if strings.HasPrefix(flag, "-") || dir != "" {
				return fail()
			}
			dir = flag
		}
	}
	if dir == "" {
		dir = "."
	}
	if command == "init" {
		err := writeStarter(dir, guided)
		if errors.Is(err, os.ErrExist) {
			fmt.Fprintln(os.Stderr, "agentgate.config.json already exists, not overwriting.")
			return 1
		}
		if err != nil {
			return fail()
		}
		return 0
	}
	starter, err := standalone.ReadStarter(dir)
	if err != nil {
		return fail()
	}
	if command == "simulate" {
		if starter.Protected() {
			fmt.Fprintln(os.Stderr, "Simulation is anonymous. Use a public starter for this command.")
			return 1
		}
		if err = simulate(starter); err != nil {
			fmt.Fprintln(os.Stderr, "Simulation failed. Check the public starter tools and listener.")
			return 1
		}
		return 0
	}
	gw, err := starter.Gateway(host, port)
	if err != nil {
		return fail()
	}
	issues := starter.Report(os.Stdout)
	if command == "check" {
		for _, line := range issues {
			fmt.Println(line)
		}
		if len(issues) != 0 {
			return 1
		}
		fmt.Println("No problems found.")
		return 0
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err = listen(ctx, gw, host, port, 5*time.Second); err != nil {
		return fail()
	}
	return 0
}

func simulate(s *standalone.Starter) error {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer ln.Close()
	g, err := s.Gateway("127.0.0.1", ln.Addr().(*net.TCPAddr).Port)
	if err != nil {
		return err
	}
	server := http.Server{Handler: g, ReadHeaderTimeout: 5 * time.Second}
	defer server.Close()
	go func() { _ = server.Serve(ln) }()
	base := "http://" + ln.Addr().String()
	fmt.Println("simulating", base)
	client := http.Client{Transport: &http.Transport{}, Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	type obj = map[string]any
	problem := errors.New("invalid starter response")
	request := func(path, method string, params obj) (obj, error) {
		verb := "GET"
		var b []byte
		if method != "" {
			verb = "POST"
			b, _ = json.Marshal(obj{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
		}
		req, e := http.NewRequest(verb, base+path, bytes.NewReader(b))
		if e != nil {
			return nil, e
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if method == "server/discover" {
			req.Header.Set("Mcp-Protocol-Version", gateway.Current)
			req.Header.Set("Mcp-Method", method)
		}
		res, e := client.Do(req)
		if e != nil {
			return nil, e
		}
		defer res.Body.Close()
		var result obj
		if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&result) != nil {
			return nil, problem
		}
		if method != "" {
			result, _ = result["result"].(obj)
		}
		if result == nil || result["isError"] == true {
			return nil, problem
		}
		return result, nil
	}
	if _, err = request("/mcp", "initialize", obj{"protocolVersion": "2025-11-25", "capabilities": obj{}, "clientInfo": obj{"name": "agentgate simulate", "version": "1"}}); err != nil {
		return err
	}
	fmt.Println("ok   MCP initialize")
	list, err := request("/mcp", "tools/list", obj{})
	if err != nil {
		return err
	}
	tools, _ := list["tools"].([]any)
	if len(tools) != 1 {
		return problem
	}
	tool, _ := tools[0].(obj)
	if tool["name"] != s.ToolName() {
		return problem
	}
	fmt.Println("ok   MCP tools/list")
	key := "text"
	if s.ToolName() == "search_products" {
		key = "query"
	}
	value, err := request("/mcp", "tools/call", obj{"name": s.ToolName(), "arguments": obj{key: "example"}})
	if err != nil {
		return err
	}
	parts, _ := value["content"].([]any)
	if len(parts) != 1 {
		return problem
	}
	first, _ := parts[0].(obj)
	fmt.Printf("ok   MCP tools/call %s {\"%s\":\"example\"} - %.90s\n", s.ToolName(), key, first["text"])
	card, err := request("/.well-known/agent-card.json", "", nil)
	if err != nil || card["name"] == nil || card["protocolVersion"] == nil && card["supportedInterfaces"] == nil {
		return problem
	}
	fmt.Println("ok   A2A agent card")
	versions, err := request("/mcp", "server/discover", obj{"_meta": obj{"io.modelcontextprotocol/protocolVersion": gateway.Current, "io.modelcontextprotocol/clientCapabilities": obj{}}})
	if err != nil || versions["supportedVersions"] == nil {
		return problem
	}
	fmt.Println("ok   MCP 2026-07-28 server/discover")
	if _, err = request("/a2a", "message/send", obj{"message": obj{"kind": "message", "role": "user", "messageId": "starter", "parts": []obj{{"kind": "text", "text": "Hello from agentgate simulate"}}}}); err != nil {
		return err
	}
	fmt.Println("ok   A2A message/send")
	return nil
}

// Command agentgate-doctor-go is the native Go entry point for Doctor.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/doctor"
)

const usage = `AgentGate Connect commands
  init [dir] [--guided]   Create agentgate.config.json without overwriting an existing file.
  check [dir]             Inspect this starter and its access policies.
  simulate [dir]          Call a public starter on loopback over MCP and A2A.
  serve [dir]             Serve the starter on 127.0.0.1:3000. Accepts --host IP and --port N.
  --portable              Optional on these four commands. Required in the TypeScript CLI to use JSON.
  connect FILE            Serve reviewed MCP, A2A and OpenAPI sources. --validate offline or --check discovery.
  doctor URL              Inspect a website. The doctor prefix is optional. Use --stdio for local MCP.
  --search-quality FILE [--json]   Score recorded search results offline. Makes no calls.
  baseline capture|compare    Capture or compare one caller's tool listing.
  registry export|validate    Prepare local MCP Registry files without submitting.
  governance summary|diff     Inspect private policy reports offline.
  efficiency FILE|-           Measure serialized responses. Add --max-bytes N for CI.
  operations-migrate          Review journal migration. Writes require --apply.
  --version                   Display this package's version.
agentgate-doctor-go URL [--front-door] [--domain-root] [--storefront]
  [--registry namespace/name] [--disable areas] [--origin URL] [--bearer-env NAME] [--header "X-Api-Key: ..."] [--allow-cross-origin]
agentgate-doctor-go --stdio [--legacy] [--env NAME] [--cases FILE --allow-tools a,b] -- command [args...]
Both modes accept --json, --expect-tools a,b and --timeout MS (default 5000).
Only launch trusted programs. Only reviewed local cases execute tools.`

func main() { os.Exit(run(os.Args[1:])) }

func run(args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, usage)
		return 2
	}
	if args[0] == "help" {
		fmt.Println(usage)
		return 0
	}
	switch args[0] {
	case "-v", "--version", "version":
		fmt.Println("agentgate-doctor-go", doctor.Version)
		return 0
	case "init", "serve", "check", "simulate":
		return starterCommand(args[0], args[1:])
	}
	if len(args) > 0 && args[0] == "efficiency" {
		return efficiencyCommand(args[1:])
	}
	if len(args) > 0 && args[0] == "registry" {
		return registryCommand(args[1:])
	}
	if len(args) > 0 && args[0] == "governance" {
		return governanceCommand(args[1:])
	}
	if len(args) > 0 && args[0] == "operations-migrate" {
		return migrationCommand(args[1:])
	}
	if len(args) > 0 && args[0] == "connect" {
		return connectCommand(args[1:])
	}
	if len(args) > 0 && args[0] == "baseline" {
		return baseline(args[1:])
	}
	if len(args) > 0 && args[0] == "doctor" {
		args = args[1:]
	}
	if len(args) > 0 && args[0] == "--search-quality" {
		return searchQuality(args[1:])
	}
	invalid := func() int {
		fmt.Fprintln(os.Stderr, "Invalid Doctor options, environment, target or case plan. Use --help.")
		return 2
	}
	target := ""
	var cmd, env []string
	var web doctor.SiteOptions
	var local doctor.StdioOptions
	common := doctor.Options{}
	seen := map[string]bool{}
	if cut := slices.Index(args, "--"); cut >= 0 {
		cmd = args[cut+1:]
		args = args[:cut]
		if len(cmd) == 0 {
			return invalid()
		}
	}
	for i := 0; i < len(args); i++ {
		k := args[i]
		if !strings.HasPrefix(k, "-") {
			if target != "" || k == "" {
				return invalid()
			}
			target = k
			continue
		}
		if seen[k] && k != "--env" && k != "--header" {
			return invalid()
		}
		seen[k] = true
		switch k {
		case "-h", "--help":
			fmt.Println(usage)
			return 0
		case "--json", "--stdio":
		case "--legacy":
			local.Legacy = true
		case "--allow-cross-origin":
			web.AllowCrossOrigin = true
		case "--front-door":
			web.FrontDoor = true
		case "--domain-root":
			web.DomainRoot = true
		case "--storefront":
			web.Storefront = true
		default:
			i++
			if i >= len(args) || args[i] == "" || strings.HasPrefix(args[i], "--") {
				return invalid()
			}
			v := args[i]
			switch k {
			case "--timeout":
				ms, e := strconv.Atoi(v)
				if e != nil || ms < 1 || ms > 120000 {
					return invalid()
				}
				common.Timeout = time.Duration(ms) * time.Millisecond
			case "--env":
				env = append(env, v)
			case "--cases":
				local.Cases = v
			case "--expect-tools":
				common.ExpectTools = strings.Split(v, ",")
			case "--allow-tools":
				local.AllowTools = strings.Split(v, ",")
			case "--disable":
				web.Disable = strings.Split(v, ",")
			case "--origin":
				web.Origin = v
			case "--registry":
				web.Registry = v
			case "--header":
				key, value, ok := strings.Cut(v, ":")
				key = http.CanonicalHeaderKey(strings.TrimSpace(key))
				if !ok || web.Headers.Get(key) != "" || strings.TrimSpace(value) == "" {
					return invalid()
				}
				if web.Headers == nil {
					web.Headers = http.Header{}
				}
				web.Headers.Set(key, strings.TrimSpace(value))
			case "--bearer-env":
				token := os.Getenv(v)
				if strings.TrimSpace(token) == "" {
					return invalid()
				}
				if web.Headers.Get("Authorization") != "" {
					return invalid()
				}
				if web.Headers == nil {
					web.Headers = http.Header{}
				}
				web.Headers.Set("Authorization", "Bearer "+token)
			default:
				return invalid()
			}
		}
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	var r *doctor.Report
	var e error
	if seen["--stdio"] {
		if target != "" || len(cmd) == 0 || web.Headers != nil || web.AllowCrossOrigin || web.DomainRoot || web.FrontDoor || web.Storefront || len(web.Disable) != 0 || web.Origin != "" || web.Registry != "" {
			return invalid()
		}
		local.Options = common
		local.Env = env
		r, e = doctor.CheckStdio(ctx, cmd, local)
	} else {
		if target == "" || len(cmd) > 0 || local.Legacy || len(env) > 0 || local.Cases != "" || len(local.AllowTools) > 0 {
			return invalid()
		}
		web.Options = common
		r, e = doctor.Check(ctx, target, web)
	}
	if e != nil {
		return invalid()
	}
	if seen["--json"] {
		if json.NewEncoder(os.Stdout).Encode(r) != nil {
			return 2
		}
	} else {
		fmt.Println(r.String())
	}
	return r.ExitCode()
}

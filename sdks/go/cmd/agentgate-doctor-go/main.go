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

const usage = `agentgate-doctor-go URL [--front-door] [--domain-root] [--storefront]
  [--registry namespace/name] [--disable areas] [--origin URL] [--bearer-env NAME]
agentgate-doctor-go --stdio [--legacy] [--env NAME] [--cases FILE --allow-tools a,b] -- command [args...]
Both modes accept --json, --expect-tools a,b and --timeout MS (default 5000).
Only launch trusted programs. Only reviewed local cases execute tools.`

func main() { os.Exit(run(os.Args[1:])) }

func run(args []string) int {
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
		if seen[k] && k != "--env" {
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
			case "--bearer-env":
				token := os.Getenv(v)
				if strings.TrimSpace(token) == "" {
					return invalid()
				}
				web.Headers = http.Header{"Authorization": {"Bearer " + token}}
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
		if target != "" || len(cmd) == 0 || web.Headers != nil || web.DomainRoot || web.FrontDoor || web.Storefront || len(web.Disable) != 0 || web.Origin != "" || web.Registry != "" {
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
		for _, f := range r.Checks {
			fmt.Println(f.Status, f.ID, f.Observed)
		}
		fmt.Printf("%d tools listed, %d calls\n", r.Tools.Count, r.ToolCalls)
	}
	return r.ExitCode()
}

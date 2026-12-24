package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/doctor"
)

const maxFile = 4 << 20

func baseline(args []string) int {
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		fmt.Println("baseline capture URL --profile NAME --out FILE [--endpoint URL]\nbaseline compare URL --profile NAME --against FILE\nBoth accept --header-env NAME, --timeout MS and --json.")
		return 0
	}
	capture := len(args) > 0 && args[0] == "capture"
	kind := "agentgate-baseline-comparison"
	if capture {
		kind = "agentgate-baseline-capture"
	}
	emit := func(value map[string]any) int {
		if slices.Contains(args, "--json") {
			if json.NewEncoder(os.Stdout).Encode(value) != nil {
				return 2
			}
		} else if value["status"] == "captured" {
			fmt.Printf("Captured %v tools. Review the private candidate before approval. No tools called.\n", value["toolCount"])
		} else {
			fmt.Println(value["status"], "-", value["reason"])
			changes, _ := value["changes"].([]map[string]any)
			for _, c := range changes {
				tool, _ := c["tool"].(string)
				fmt.Println(" ", tool, c["field"])
			}
		}
		switch value["status"] {
		case "pass", "captured":
			return 0
		case "inconclusive":
			return 2
		default:
			return 1
		}
	}
	fail := func(status, reason string) int {
		out := map[string]any{"kind": kind, "schemaVersion": 1, "status": status, "reason": reason, "toolCalls": 0}
		if !capture {
			out["changes"] = []any{}
		}
		return emit(out)
	}
	usage := func() int { return fail("inconclusive", "invalid options or unreadable baseline") }
	if len(args) < 2 || !capture && args[0] != "compare" {
		return usage()
	}
	allowed := []string{"--profile", "--timeout", "--header-env", "--json"}
	file := "--against"
	if capture {
		file = "--out"
		allowed = append(allowed, "--endpoint")
	}
	allowed = append(allowed, file)
	flags := map[string]string{}
	for i := 2; i < len(args); i++ {
		k := args[i]
		if !slices.Contains(allowed, k) || flags[k] != "" {
			return usage()
		}
		if k == "--json" {
			flags[k] = "yes"
			continue
		}
		i++
		if i >= len(args) || args[i] == "" || strings.HasPrefix(args[i], "-") {
			return usage()
		}
		flags[k] = args[i]
	}
	path := flags[file]
	if path == "" || flags["--profile"] == "" || regexp.MustCompile(`^(?:[A-Za-z][A-Za-z0-9+.-]*://|[\\/]{2})|[\x00-\x1f]`).MatchString(path) {
		return usage()
	}
	opts := doctor.BaselineOptions{Profile: flags["--profile"], Endpoint: flags["--endpoint"]}
	if raw := flags["--timeout"]; raw != "" {
		n, e := strconv.ParseUint(raw, 10, 31)
		if e != nil || raw[0] == '0' || n == 0 {
			return usage()
		}
		opts.Timeout = time.Duration(n) * time.Millisecond
	}
	if name := flags["--header-env"]; name != "" {
		if !regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`).MatchString(name) {
			return usage()
		}
		m := regexp.MustCompile(`(?i)^(authorization|x-api-key): *([ -~]+)$`).FindStringSubmatch(os.Getenv(name))
		if m == nil {
			return usage()
		}
		opts.Headers = http.Header{m[1]: {m[2]}}
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	if capture {
		result, err := doctor.CaptureBaseline(ctx, args[1], opts)
		if err != nil {
			if problem, ok := err.(*doctor.BaselineError); ok {
				return fail(problem.Status, problem.Reason)
			}
			return usage()
		}
		data, err := json.MarshalIndent(result, "", "  ")
		if err != nil || len(data) >= maxFile {
			return usage()
		}
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return fail("inconclusive", "cannot create candidate. Use a new file in a private directory.")
		}
		_, err = f.Write(append(data, '\n'))
		if f.Close() != nil || err != nil {
			return usage()
		}
		return emit(map[string]any{"kind": kind, "schemaVersion": 1, "status": "captured", "toolCount": len(result["tools"].([]any)), "toolCalls": 0})
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxFile {
		return usage()
	}
	f, err := os.Open(path)
	if err != nil {
		return usage()
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(info, current) {
		return usage()
	}
	data, err := io.ReadAll(io.LimitReader(f, maxFile+1))
	if err != nil || int64(len(data)) != info.Size() {
		return usage()
	}
	return emit(doctor.CompareBaseline(ctx, args[1], data, opts))
}

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

func efficiencyCommand(args []string) int {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		fmt.Println("efficiency <fixture.json|-> [--json] [--max-bytes N]")
		return 0
	}
	invalid := func() int {
		fmt.Fprintln(os.Stderr, "Expected a readable local UTF-8 JSON fixture within the analysis limits (4 MiB, 100,000 values, depth 64).")
		return 2
	}
	var maxBytes *int64
	path := ""
	asJSON := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--json" && !asJSON:
			asJSON = true
		case a == "--max-bytes" && maxBytes == nil && i+1 < len(args):
			i++
			n, err := strconv.ParseUint(args[i], 10, 53)
			if err != nil {
				return invalid()
			}
			budget := int64(n)
			maxBytes = &budget
		case a != "" && path == "" && (a == "-" || !strings.HasPrefix(a, "-")) && !regexp.MustCompile(`(?i)^(?:[a-z][a-z0-9+.-]*://|[\\/]{2})`).MatchString(a):
			path = a
		default:
			return invalid()
		}
	}
	source := os.Stdin
	if path != "-" {
		stat, err := os.Stat(path)
		if err != nil || !stat.Mode().IsRegular() || stat.Size() > gateway.EfficiencyLimit {
			return invalid()
		}
		source, err = os.Open(path)
		if err != nil {
			return invalid()
		}
		defer source.Close()
	}
	raw, err := io.ReadAll(io.LimitReader(source, gateway.EfficiencyLimit+1))
	var value any
	if err != nil || len(raw) > gateway.EfficiencyLimit || !utf8.Valid(raw) || json.Unmarshal(bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf}), &value) != nil {
		return invalid()
	}
	r, err := gateway.AnalyzeToolResult(value, maxBytes)
	if err != nil {
		return invalid()
	}
	if asJSON {
		_ = json.NewEncoder(os.Stdout).Encode(r)
	} else {
		mirror := "no"
		if r.TextMirror {
			mirror = "yes"
		}
		fmt.Printf("AgentGate efficiency report\n  JSON bytes            %d\n  Estimated tokens      ~%d\n  Repeated objects      %d\n  Repeated image URLs   %d\n  JSON text mirror      %s\n", r.Bytes, r.EstimatedTokens, r.RepeatedObjects, r.RepeatedImageURLs, mirror)
		if maxBytes != nil {
			status := "within budget"
			if r.OverBudget {
				status = "exceeded"
			}
			fmt.Printf("  Byte budget           %d (%s)\n", *maxBytes, status)
		}
		if len(r.Recommendations) > 0 {
			fmt.Println("\nSuggestions")
			for _, tip := range r.Recommendations {
				fmt.Println("  - " + tip)
			}
		}
	}
	if r.OverBudget {
		return 1
	}
	return 0
}

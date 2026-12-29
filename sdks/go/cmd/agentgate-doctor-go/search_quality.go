package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/bdbrown4/agentgate/sdks/go/doctor"
)

func searchQuality(args []string) int {
	invalid := func() int {
		fmt.Fprintln(os.Stderr, "Invalid search quality plan. Use --search-quality FILE [--json] with a local JSON file up to 1 MiB.")
		return 2
	}
	if len(args) < 1 || len(args) > 2 || strings.HasPrefix(args[0], "-") || (len(args) == 2 && args[1] != "--json") {
		return invalid()
	}
	q, err := doctor.ReadSearchQuality(args[0])
	if err != nil {
		return invalid()
	}
	if len(args) == 2 {
		report := map[string]any{"schemaVersion": 1, "tool": "agentgate-doctor", "transport": "offline", "toolCalls": 0,
			"ok": q.Failed == 0, "assessments": map[string]any{"searchQuality": q}}
		if json.NewEncoder(os.Stdout).Encode(report) != nil {
			return 2
		}
	} else {
		fmt.Println(q)
	}
	if q.Failed > 0 {
		return 1
	}
	return 0
}

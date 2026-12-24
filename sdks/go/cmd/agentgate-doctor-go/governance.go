package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func governanceCommand(args []string) int {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		fmt.Println("governance summary REPORT | governance diff APPROVED CANDIDATE [--json] (local files up to 4 MiB)")
		return 0
	}
	if len(args) > 0 && args[len(args)-1] == "--json" {
		args = args[:len(args)-1]
	}
	invalid := func() int {
		fmt.Fprintln(os.Stderr, "Invalid governance evidence. Check local JSON files, schema and deployment labels.")
		return 2
	}
	if !(len(args) == 2 && args[0] == "summary" || len(args) == 3 && args[0] == "diff") {
		return invalid()
	}
	var docs []gateway.Object
	for _, name := range args[1:] {
		raw, ok := localJSON(name, 4<<20)
		if !ok {
			return invalid()
		}
		v, ok := raw.(gateway.Object)
		if !ok {
			return invalid()
		}
		docs = append(docs, v)
	}
	var result gateway.Object
	var err error
	if len(docs) == 1 {
		result, err = gateway.SummarizeGovernanceReport(docs[0])
	} else {
		result, err = gateway.CompareGovernanceReports(docs[0], docs[1])
	}
	if err != nil {
		return invalid()
	}
	if json.NewEncoder(os.Stdout).Encode(result) != nil {
		return invalid()
	}
	if result["ok"] == true {
		return 0
	}
	return 1
}

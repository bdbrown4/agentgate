package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"unicode/utf8"

	"github.com/bdbrown4/agentgate/sdks/go/registry"
)

func registryCommand(args []string) int {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		fmt.Println("registry export <card.json> | registry validate <server.json> (offline, UTF-8, up to 1 MiB)")
		return 0
	}
	invalid := func() int {
		fmt.Fprintln(os.Stderr, "agentgate registry: expected export or validate and a local UTF-8 JSON file up to 1 MiB.")
		return 2
	}
	if len(args) != 2 || args[0] != "validate" && args[0] != "export" {
		return invalid()
	}
	path := args[1]
	if path == "" || path[0] == '-' || regexp.MustCompile(`^(?:[\\/]{2}|[a-zA-Z][a-zA-Z0-9+.-]*:)`).MatchString(path) && !regexp.MustCompile(`^[a-zA-Z]:[\\/]`).MatchString(path) {
		return invalid()
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return invalid()
	}
	f, err := os.Open(path)
	if err != nil {
		return invalid()
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, (1<<20)+1))
	var value any
	if err != nil || len(raw) > 1<<20 || !utf8.Valid(raw) || json.Unmarshal(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")), &value) != nil {
		return invalid()
	}
	if args[0] == "validate" {
		err = registry.ValidateManifest(value)
		if err == nil {
			fmt.Println("server.json passed local validation for the remote-only profile.")
			return 0
		}
	} else {
		var result map[string]any
		result, err = registry.BuildManifest(value)
		if err == nil {
			data, _ := json.MarshalIndent(result, "", "  ")
			fmt.Println(string(data))
			return 0
		}
	}
	fmt.Fprintln(os.Stderr, "agentgate registry:", err)
	return 1
}

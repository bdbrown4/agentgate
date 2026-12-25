package doctor

import "regexp"

var (
	compactMention = regexp.MustCompile(`(?i)\b(?:responseMode\b[\s"'\x60:=]*(?:to\s+)?["'\x60]?\bcompact\b|compact\b["'\x60]?\s+(?:mode|responses?|results?|output|format|repl(?:y|ies))\b|(?:prefer|use|choose)\s+["'\x60]?compact\b["'\x60]?(?:\s+(?:for|when|unless|to|if)\b|[.,;!]|$))`)
	compactClause  = regexp.MustCompile(`(?i)[;\r\n]|[.!?](?:\s|$)|,\s*(?:then|and|but)\b`)
	compactName    = regexp.MustCompile(`[A-Za-z_0-9.-]+`)
)

func compactEligible(tool object) bool {
	mode := obj(obj(obj(tool["inputSchema"])["properties"])["responseMode"])
	if mode == nil {
		return false
	}
	if kind, ok := mode["type"]; ok && str(kind) != "string" {
		stringKind := false
		for _, v := range arr(kind) {
			if str(v) == "string" {
				stringKind = true
				break
			}
		}
		if !stringKind {
			return false
		}
	}
	for _, key := range []string{"enum", "oneOf", "anyOf"} {
		choices, ok := mode[key].([]any)
		if !ok {
			continue
		}
		full, compact := false, false
		for _, v := range choices {
			if key != "enum" {
				v = obj(v)["const"]
			}
			full = full || str(v) == "full"
			compact = compact || str(v) == "compact"
		}
		if full && compact {
			return true
		}
		if key == "enum" {
			return false
		}
	}
	return false
}

// A recommendation for a different tool does not explain this tool's response modes.
func compactGuidance(tools map[string]object, instructions string) (bool, bool) {
	n := 0
	missing := map[string]struct{}{}
	for name, t := range tools {
		if compactEligible(t) {
			n++
			if !compactMention.MatchString(str(t["description"])) {
				missing[name] = struct{}{}
			}
		}
	}
	if len(missing) > 0 {
		for _, clause := range compactClause.Split(instructions, -1) {
			if !compactMention.MatchString(clause) {
				continue
			}
			named := false
			for _, word := range compactName.FindAllString(clause, -1) {
				if tools[word] != nil {
					named = true
					delete(missing, word)
				}
			}
			if !named && n == 1 || len(missing) == 0 {
				return true, true
			}
		}
	}
	return n > 0, len(missing) == 0
}

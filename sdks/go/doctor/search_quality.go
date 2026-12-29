package doctor

import (
	"fmt"
	"regexp"
	"strings"
)

// SearchQuality is a redacted summary. Only scored cases contribute to the counters.
type SearchQuality struct {
	Planned       int            `json:"planned"`
	Scored        int            `json:"scored"`
	Passed        int            `json:"passed"`
	Failed        int            `json:"failed"`
	PositiveCases int            `json:"positiveCases"`
	NegativeCases int            `json:"negativeCases"`
	Counts        map[string]int `json:"counts"`
	Cases         []SearchResult `json:"cases"`
}

// SearchResult uses one-based positions. A zero FirstRank means no expected ID appeared.
type SearchResult struct {
	Index      int      `json:"index"`
	Expected   int      `json:"expected"`
	Returned   int      `json:"returned"`
	Matched    int      `json:"matched"`
	Unexpected int      `json:"unexpected"`
	Duplicates int      `json:"duplicates"`
	FirstRank  int      `json:"firstRank"`
	Issues     []string `json:"issues"`
}

func newQuality(n int) *SearchQuality {
	return &SearchQuality{Planned: n, Cases: []SearchResult{}, Counts: map[string]int{
		"empty": 0, "missing": 0, "unexpected": 0, "negativeHit": 0, "duplicate": 0, "rank": 0,
	}}
}

var searchField = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,63}$`)

func fieldOK(value any) bool {
	name := str(value)
	return name != "constructor" && name != "prototype" && name != "__proto__" && searchField.MatchString(name)
}

func searchLabel(value any, limit int) bool {
	s := str(value)
	if s == "" || len(s) > limit || s != strings.Trim(s, " ") {
		return false
	}
	for _, r := range s {
		if r < 32 || r == 127 || r == '\ufffd' {
			return false
		}
	}
	return true
}

func validIDs(ids []any, distinct bool) bool {
	if ids == nil || len(ids) > 1000 {
		return false
	}
	seen := map[string]bool{}
	for _, v := range ids {
		if !searchLabel(v, 256) || (distinct && seen[str(v)]) {
			return false
		}
		seen[str(v)] = true
	}
	return true
}

func validSearch(rule object, local bool) bool {
	ids := arr(rule["expectedIds"])
	if !validIDs(ids, true) {
		return false
	}
	for k, v := range rule {
		switch k {
		case "expectedIds":
		case "allowExtra":
			if val, ok := v.(bool); !ok || val && len(ids) == 0 {
				return false
			}
		case "maxFirstRank":
			if !integer(v) || v.(float64) < 1 || v.(float64) > 1000 || len(ids) == 0 {
				return false
			}
		case "itemsPath", "idField":
			if !local {
				return false
			}
		case "query", "resultIds":
			if local {
				return false
			}
		default:
			return false
		}
	}
	if !local {
		return searchLabel(rule["query"], 512) && validIDs(arr(rule["resultIds"]), false)
	}
	path := arr(rule["itemsPath"])
	if path == nil || len(path) > 8 || !fieldOK(rule["idField"]) {
		return false
	}
	for _, key := range path {
		if !fieldOK(key) {
			return false
		}
	}
	return true
}

func (q *SearchQuality) score(rule object, results []any) SearchResult {
	expected, seen := map[string]bool{}, map[string]bool{}
	for _, v := range arr(rule["expectedIds"]) {
		expected[str(v)] = true
	}
	row := SearchResult{Index: q.Scored + 1, Expected: len(expected), Returned: len(results), Issues: []string{}}
	for i, v := range results {
		key := str(v)
		if seen[key] {
			row.Duplicates++
			continue
		}
		seen[key] = true
		if expected[key] {
			if row.FirstRank == 0 {
				row.FirstRank = i + 1
			}
			row.Matched++
		} else {
			row.Unexpected++
		}
	}
	issue := func(name string) { row.Issues = append(row.Issues, name); q.Counts[name]++ }
	if row.Expected > 0 {
		q.PositiveCases++
		if row.Returned == 0 {
			issue("empty")
		} else if row.Matched < row.Expected {
			issue("missing")
		}
		if row.Unexpected > 0 && rule["allowExtra"] != true {
			issue("unexpected")
		}
	} else {
		q.NegativeCases++
		if row.Returned > 0 {
			issue("negativeHit")
		}
	}
	if row.Duplicates > 0 {
		issue("duplicate")
	}
	if rank, ok := rule["maxFirstRank"].(float64); ok && row.FirstRank > int(rank) {
		issue("rank")
	}
	if len(row.Issues) > 0 {
		q.Failed++
	} else {
		q.Passed++
	}
	q.Scored++
	q.Cases = append(q.Cases, row)
	return row
}

func (q *SearchQuality) scoreLocal(rule object, items any) (SearchResult, bool) {
	for _, key := range arr(rule["itemsPath"]) {
		items = obj(items)[str(key)]
	}
	list := arr(items)
	if list == nil || len(list) > 1000 {
		return SearchResult{}, false
	}
	values := make([]any, len(list))
	for i, row := range list {
		values[i] = obj(row)[str(rule["idField"])]
	}
	if !validIDs(values, false) {
		return SearchResult{}, false
	}
	return q.score(rule, values), true
}

// AssessSearchQuality scores a UTF-8 JSON plan up to 1 MiB. It never invokes tools.
func AssessSearchQuality(data []byte) (*SearchQuality, error) {
	if len(data) > 1<<20 {
		return nil, errUsage
	}
	raw, err := decode(data, true)
	plan := obj(raw)
	rows := arr(plan["cases"])
	if err != nil || len(plan) != 1 || len(rows) < 1 || len(rows) > 500 {
		return nil, errUsage
	}
	q := newQuality(len(rows))
	for _, v := range rows {
		if !validSearch(obj(v), false) {
			return nil, errUsage
		}
		q.score(obj(v), arr(obj(v)["resultIds"]))
	}
	return q, nil
}

// ReadSearchQuality reads one bounded local plan and scores it offline.
func ReadSearchQuality(path string) (*SearchQuality, error) {
	data, err := readPlanFile(path, 1<<20)
	if err != nil {
		return nil, err
	}
	return AssessSearchQuality(data)
}

func (q SearchQuality) String() string {
	var out strings.Builder
	fmt.Fprintf(&out, "Search quality  %d passed, %d failed, %d/%d scored\nPositive cases  %d  Negative controls  %d",
		q.Passed, q.Failed, q.Scored, q.Planned, q.PositiveCases, q.NegativeCases)
	for _, c := range q.Cases {
		if len(c.Issues) > 0 {
			fmt.Fprintf(&out, "\nCase %d  %s", c.Index, strings.Join(c.Issues, ", "))
		}
	}
	return out.String()
}

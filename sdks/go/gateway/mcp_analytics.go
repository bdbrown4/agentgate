package gateway

import (
	"errors"
	"maps"
	"net/http"
	"sync"
	"time"
)

// MCPCount is a fixed-label UTC-hour total. Sink increments always have Count 1.
type MCPCount struct {
	Hour     int64  `json:"hour"`
	Method   string `json:"method"`
	Protocol string `json:"protocol"`
	Source   string `json:"source"`
	Outcome  string `json:"outcome"`
	Count    int64  `json:"count"`
}

// MCPAnalyticsOptions configures a per-instance counter. Classification is a
// hint only. All labels except monitor, test and referral become unattributed.
type MCPAnalyticsOptions struct {
	Hours    *int
	Classify func(*http.Request) string
	OnCount  func(MCPCount)
}

// MCPAnalytics never stores an HTTP request, argument, session or principal.
type MCPAnalytics struct {
	hours    int64
	classify func(*http.Request) string
	sink     func(MCPCount)
	mu       sync.Mutex
	current  int64
	totals   map[MCPCount]int64
}

// NewMCPAnalytics returns a counter for Options.MCPAnalytics. Default lifetime is 24 UTC hours.
func NewMCPAnalytics(o MCPAnalyticsOptions) (*MCPAnalytics, error) {
	hours := 24
	if o.Hours != nil {
		hours = *o.Hours
	}
	if hours < 1 || hours > 24 {
		return nil, errors.New("hours must be 1 through 24")
	}
	return &MCPAnalytics{hours: int64(hours), classify: o.Classify, sink: o.OnCount, totals: make(map[MCPCount]int64)}, nil
}

func (c *MCPAnalytics) prune() int64 {
	now := time.Now().UTC().Truncate(time.Hour).UnixMilli()
	if c.totals == nil {
		// The Go zero value has the same defaults as NewMCPAnalytics.
		c.hours = 24
		c.totals = make(map[MCPCount]int64)
	}
	if now != c.current {
		maps.DeleteFunc(c.totals, func(key MCPCount, _ int64) bool { return key.Hour > now || key.Hour <= now-c.hours*3600000 })
		c.current = now
	}
	return now
}

// Snapshot returns detached totals, in no particular order.
func (c *MCPAnalytics) Snapshot() []MCPCount {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.prune()
	rows := make([]MCPCount, 0, len(c.totals))
	for row, n := range c.totals {
		row.Count = n
		rows = append(rows, row)
	}
	return rows
}

func (c *MCPAnalytics) source(r *http.Request) (source string) {
	source = "unattributed"
	if c.classify != nil {
		defer func() { _ = recover() }()
		switch c.classify(r) {
		case "monitor":
			return "monitor"
		case "test":
			return "test"
		case "referral":
			return "referral"
		}
	}
	return source
}

func mcpOutcome(reply Object, pending bool) string {
	if reply == nil {
		return "cancelled"
	}
	result := obj(reply["result"])
	if result == nil || has(reply, "error") {
		return "error"
	}
	if pending || result["resultType"] == "input_required" {
		return "pending"
	}
	if result["isError"] == true || result["error"] != nil {
		return "error"
	}
	return "success"
}

func (c *MCPAnalytics) observe(r *http.Request, method string, modern bool, reply Object, pending bool) {
	switch method {
	case "initialize", "server/discover", "tools/list", "tools/call":
	default:
		return
	}
	protocol := "legacy"
	if modern {
		protocol = "modern"
	}
	delta := MCPCount{Method: method, Protocol: protocol, Source: c.source(r), Outcome: mcpOutcome(reply, pending)}
	c.mu.Lock()
	delta.Hour = c.prune()
	c.totals[delta]++
	c.mu.Unlock()
	if c.sink != nil {
		defer func() { _ = recover() }()
		delta.Count = 1
		c.sink(delta)
	}
}

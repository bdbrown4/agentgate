package gateway

import (
	"errors"
	"slices"
	"sync"
	"time"
)

type PolicyEffect string

const (
	Allow PolicyEffect = "allow"
	Deny  PolicyEffect = "deny"
	Ask   PolicyEffect = "ask"
)

// Zero/negative maxima block the rule. Nil maxima are unbounded.
type PolicyRule struct {
	Effect       PolicyEffect `json:"effect"`
	Tool         string       `json:"tool,omitempty"`
	Read         bool         `json:"read,omitempty"`
	Scopes       []string     `json:"scopes,omitempty"`
	ExpiresAt    *int64       `json:"expiresAt,omitempty"`
	MaxUses      *int         `json:"maxUses,omitempty"`
	PerPrincipal *int         `json:"perPrincipal,omitempty"`
	source       *ruleRef
}
type ruleRef struct{ tag bool }

func (r PolicyRule) copy() PolicyRule {
	r.Scopes = slices.Clone(r.Scopes)
	if r.MaxUses != nil {
		n := *r.MaxUses
		r.MaxUses = &n
	}
	if r.PerPrincipal != nil {
		n := *r.PerPrincipal
		r.PerPrincipal = &n
	}
	if r.ExpiresAt != nil {
		n := *r.ExpiresAt
		r.ExpiresAt = &n
	}
	return r
}

func ReadOnly(tool string) PolicyRule     { return PolicyRule{Tool: tool, Read: true, Effect: Allow} }
func AskEveryTime(tool string) PolicyRule { return PolicyRule{Tool: tool, Effect: Ask} }
func AllowOnce(tool string) PolicyRule    { return Bounded(1, tool) }
func TimeLimited(duration time.Duration, tool string) PolicyRule {
	until := time.Now().Add(duration).UnixMilli()
	return PolicyRule{Tool: tool, Effect: Allow, ExpiresAt: &until}
}
func Bounded(uses int, tool string) PolicyRule {
	return PolicyRule{Tool: tool, Effect: Allow, MaxUses: &uses}
}
func Denied(tool string) PolicyRule { return PolicyRule{Tool: tool, Effect: Deny} }

type PolicyDecision struct {
	Effect   PolicyEffect `json:"effect"`
	Reason   string       `json:"reason"`
	Rule     *PolicyRule  `json:"rule,omitempty"`
	Consumed bool         `json:"consumed"`
}
type PolicyOptions struct {
	Now           func() time.Time
	DefaultEffect PolicyEffect
	IsReadOnly    func(tool string) bool
}
type ruleState struct {
	rule   PolicyRule
	uses   int
	counts map[string]int
}

// ToolPolicy is local to the process. Host predicates must be pure as they
// are evaluated under the same lock that consumes a bounded authorization.
type ToolPolicy struct {
	mu      sync.Mutex
	states  []*ruleState
	paused  bool
	options PolicyOptions
}

func validEffect(e PolicyEffect) bool { return e == Allow || e == Deny || e == Ask }
func NewToolPolicy(rules []PolicyRule, options PolicyOptions) (*ToolPolicy, error) {
	if options.Now == nil {
		options.Now = time.Now
	}
	if options.DefaultEffect == "" {
		options.DefaultEffect = Ask
	}
	if !validEffect(options.DefaultEffect) {
		return nil, errors.New("invalid default effect")
	}
	p := &ToolPolicy{options: options}
	for _, r := range rules {
		if err := p.AddRule(r); err != nil {
			return nil, err
		}
	}
	return p, nil
}
func (p *ToolPolicy) Paused() bool { p.mu.Lock(); defer p.mu.Unlock(); return p.paused }
func (p *ToolPolicy) Pause()       { p.mu.Lock(); defer p.mu.Unlock(); p.paused = true }
func (p *ToolPolicy) Resume()      { p.mu.Lock(); defer p.mu.Unlock(); p.paused = false }
func (p *ToolPolicy) AddRule(r PolicyRule) error {
	if !validEffect(r.Effect) {
		return errors.New("invalid policy effect")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	r = r.copy()
	r.source = &ruleRef{}
	p.states = append(p.states, &ruleState{rule: r, counts: map[string]int{}})
	return nil
}
func (p *ToolPolicy) Revoke(tool string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	before := len(p.states)
	p.states = slices.DeleteFunc(p.states, func(s *ruleState) bool { return tool == "" || tool == s.rule.Tool || tool == "*" && s.rule.Tool == "" })
	return before - len(p.states)
}
func (p *ToolPolicy) Rules() []PolicyRule {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]PolicyRule, len(p.states))
	for i, s := range p.states {
		out[i] = s.rule.copy()
	}
	return out
}
func (p *ToolPolicy) matches(s *ruleState, tool string, who Principal) bool {
	r := s.rule
	if r.Tool != "" && r.Tool != "*" && r.Tool != tool || r.Read && (p.options.IsReadOnly == nil || !p.options.IsReadOnly(tool)) {
		return false
	}
	for _, scope := range r.Scopes {
		if !slices.Contains(who.Scopes, scope) {
			return false
		}
	}
	return (r.ExpiresAt == nil || p.options.Now().UnixMilli() < *r.ExpiresAt) && (r.MaxUses == nil || s.uses < *r.MaxUses) && (r.PerPrincipal == nil || s.counts[who.ID] < *r.PerPrincipal)
}
func (p *ToolPolicy) choose(tool string, who Principal) (PolicyDecision, *ruleState) {
	if p.paused {
		return PolicyDecision{Effect: Deny, Reason: "paused"}, nil
	}
	priority := 0
	var chosen *ruleState
	for _, s := range p.states {
		if !p.matches(s, tool, who) {
			continue
		}
		n := 1
		if s.rule.Tool != "" && s.rule.Tool != "*" {
			n++
		}
		if s.rule.Effect == Deny {
			n += 2
		}
		if n > priority {
			priority = n
			chosen = s
		}
	}
	if chosen == nil {
		return PolicyDecision{Effect: p.options.DefaultEffect, Reason: "default"}, nil
	}
	r := chosen.rule.copy()
	return PolicyDecision{Effect: r.Effect, Reason: map[PolicyEffect]string{Allow: "allowed", Ask: "ask", Deny: "denied"}[r.Effect], Rule: &r}, chosen
}
func (s *ruleState) tick(who string) {
	s.uses++
	if s.rule.PerPrincipal != nil {
		s.counts[who]++
	}
}
func (p *ToolPolicy) Decide(tool string, who Principal) PolicyDecision {
	p.mu.Lock()
	defer p.mu.Unlock()
	d, _ := p.choose(tool, who)
	return d
}
func (p *ToolPolicy) Authorize(tool string, who Principal) PolicyDecision {
	p.mu.Lock()
	defer p.mu.Unlock()
	d, s := p.choose(tool, who)
	if s != nil && d.Effect == Allow {
		if !p.matches(s, tool, who) {
			return PolicyDecision{Effect: Deny, Reason: "denied", Rule: d.Rule}
		}
		s.tick(who.ID)
		d.Consumed = true
	}
	return d
}

// Consume uses a previously returned rule, or resolves the current rule if nil.
func (p *ToolPolicy) Consume(tool string, who Principal, rule *PolicyRule) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.paused {
		return false
	}
	if rule == nil {
		d, _ := p.choose(tool, who)
		rule = d.Rule
	}
	if rule == nil {
		return true
	}
	for _, s := range p.states {
		if s.rule.source == rule.source && p.matches(s, tool, who) {
			s.tick(who.ID)
			return true
		}
	}
	return false
}

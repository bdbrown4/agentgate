package payments

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
)

type SandboxEntry struct {
	IdempotencyKey, OperationID, Payee, ProviderReference, State string
	Amount                                                       Money
}
type SandboxDispatch struct {
	IdempotencyKey string `json:"idempotencyKey"`
	Amount         Money  `json:"amount"`
}

// SandboxMethod is a concurrent process-local simulator. It never settles funds.
type SandboxMethod struct {
	Handler           string
	AllowInProduction bool
	mu                sync.Mutex
	behaviors         []string
	calls             []SandboxDispatch
	ledger            map[string]SandboxEntry
}

func NewSandboxMethod(behaviors ...string) *SandboxMethod {
	return &SandboxMethod{behaviors: slices.Clone(behaviors), ledger: map[string]SandboxEntry{}, calls: []SandboxDispatch{}}
}
func (s *SandboxMethod) Capabilities() Capabilities {
	return Capabilities{Name: "sandbox", Versions: []string{"1"}, Operations: []string{"dispatch", "status"}, Simulated: true}
}
func (s *SandboxMethod) HandlerID() string { return first(s.Handler, "sandbox-handler") }
func (s *SandboxMethod) Idempotent() bool  { return true }
func (s *SandboxMethod) Dispatches() []SandboxDispatch {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.calls)
}
func (s *SandboxMethod) Captures() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, row := range s.ledger {
		if row.State == "captured" {
			n++
		}
	}
	return n
}
func sandboxEnabled() bool {
	return os.Getenv("AGENTGATE_ALLOW_SANDBOX") == "1" && !strings.EqualFold(os.Getenv("NODE_ENV"), "production")
}

func (s *SandboxMethod) blocked() bool {
	return !s.AllowInProduction && !sandboxEnabled()
}
func (s *SandboxMethod) Dispatch(ctx context.Context, in DispatchInput) (DispatchResult, error) {
	if s.blocked() {
		return DispatchResult{Definitive: true, Reason: "SandboxMethod is simulated. Explicitly enable it in an isolated test environment."}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ledger == nil {
		s.ledger = map[string]SandboxEntry{}
	}
	k := in.IdempotencyKey
	s.calls = append(s.calls, SandboxDispatch{IdempotencyKey: k, Amount: in.Amount})
	if v, ok := s.ledger[k]; ok {
		if v.State == "failed" {
			return DispatchResult{Definitive: true, Reason: "previously failed"}, nil
		}
		return DispatchResult{OK: true, ProviderReference: v.ProviderReference, Status: v.State}, nil
	}
	behavior := "capture"
	if len(s.behaviors) > 0 {
		behavior = s.behaviors[0]
		s.behaviors = s.behaviors[1:]
	}
	switch behavior {
	case "fail-before":
		return DispatchResult{Definitive: true, Reason: "sandbox: declined before processing"}, nil
	case "fail-ambiguous":
		return DispatchResult{Reason: "sandbox: connection lost, outcome unknown"}, nil
	}
	ref := fmt.Sprintf("sbx_%d", len(s.ledger)+1)
	s.ledger[k] = SandboxEntry{IdempotencyKey: k, OperationID: in.OperationID, Amount: in.Amount, Payee: in.Payee, ProviderReference: ref, State: "captured"}
	if behavior == "commit-then-drop" {
		return DispatchResult{}, errors.New("sandbox: response dropped after commit")
	}
	return DispatchResult{OK: true, ProviderReference: ref, Status: "captured"}, nil
}
func (s *SandboxMethod) Status(ctx context.Context, key, ref string) (Evidence, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.ledger[key]
	if !ok || s.blocked() {
		return Evidence{State: "unknown", Detail: "no record for that idempotency key"}, nil
	}
	return Evidence{State: v.State, Amount: &v.Amount}, nil
}

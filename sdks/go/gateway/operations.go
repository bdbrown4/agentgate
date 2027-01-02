package gateway

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
	"github.com/bdbrown4/agentgate/sdks/go/state"
	"slices"
	"strings"
	"time"
)

// StableStringify normalizes JSON object keys. Array order is retained.
func StableStringify(v any) (string, error) { return jsonwire.Stable(v) }
func HashArguments(v any) (string, error) {
	raw, err := StableStringify(v)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte(raw))), nil
}

const DowngradeFence = "agentgate:downgrade-fence"

var (
	ErrOperationConflict   = errors.New("operation has different tool, arguments or principal")
	ErrOperationOwnership  = errors.New("operation belongs to another principal")
	ErrOperationTransition = errors.New("invalid operation transition")
	ErrUnknownOperation    = errors.New("unknown operation")
)

// OperationJournal stores one record per effect. A nil caller is reserved
// for trusted application code. Records use the same keys as the TypeScript SDK.
type OperationJournal struct {
	Store              state.Store
	Prefix, AdminScope string
	Now                func() time.Time
}

func NewOperationJournal(s state.Store) *OperationJournal {
	return &OperationJournal{Store: s, Prefix: "operations:", AdminScope: "operations:admin", Now: time.Now}
}
func (j *OperationJournal) stamp() string        { return j.Now().UTC().Format("2006-01-02T15:04:05.000Z") }
func (j *OperationJournal) key(id string) string { return j.Prefix + "op:" + id }
func (j *OperationJournal) may(row Object, p *Principal) bool {
	return p == nil || row["principalId"] == p.ID || slices.Contains(p.Scopes, j.AdminScope)
}

func recordAt(ctx context.Context, s state.Store, k string) (Object, error) {
	v, err := s.Get(ctx, k)
	if v == nil || err != nil {
		return nil, err
	}
	row, ok := v.(Object)
	if !ok {
		return nil, errors.New("invalid journal record")
	}
	return row, nil
}
func (j *OperationJournal) read(ctx context.Context, id string) (Object, error) {
	row, err := recordAt(ctx, j.Store, j.key(id))
	if row != nil || err != nil {
		return row, err
	}
	old, err := j.Store.Get(ctx, j.Prefix+id)
	if err != nil {
		return nil, err
	}
	legacy, _ := old.(Object)
	if _, ok := legacy["status"].(string); !ok || legacy["id"] != id {
		return nil, nil
	}
	won, err := j.Store.Add(ctx, j.key(id), legacy, 0)
	if err != nil {
		return nil, err
	}
	if won {
		return legacy, nil
	}
	return recordAt(ctx, j.Store, j.key(id))
}
func (j *OperationJournal) FenceLegacyID(ctx context.Context, id string) error {
	at := j.stamp()
	_, err := j.Store.Add(ctx, j.Prefix+id, Object{
		"id": DowngradeFence, "tool": DowngradeFence, "principalId": DowngradeFence, "argsHash": DowngradeFence, "status": "failed",
		"attempt": 0, "upstreamIdempotent": false, "createdAt": at, "updatedAt": at,
		"error": "Reserved by a newer AgentGate: this operation exists in a form 2.0.1 cannot read. Do not run it again on 2.0.1.",
	}, 0)
	return err
}
func (j *OperationJournal) Get(ctx context.Context, id string, caller *Principal) (Object, error) {
	row, err := j.read(ctx, id)
	if err != nil || !j.may(row, caller) {
		return nil, err
	}
	return row, nil
}
func (j *OperationJournal) Status(ctx context.Context, id string, caller *Principal) (string, error) {
	row, err := j.Get(ctx, id, caller)
	v, _ := row["status"].(string)
	return v, err
}

type BeginOperationInput struct {
	ID, Tool           string
	Args               any
	Principal          Principal
	UpstreamIdempotent bool
}
type BeginOperationResult struct {
	Record  Object `json:"record"`
	Created bool   `json:"created"`
}
type RetryOutcome struct {
	Allowed bool   `json:"allowed"`
	Record  Object `json:"record"`
	Reason  string `json:"reason"`
}

func (j *OperationJournal) Begin(ctx context.Context, in BeginOperationInput) (BeginOperationResult, error) {
	id := in.ID
	if id == "" {
		var b [16]byte
		if _, err := rand.Read(b[:]); err != nil {
			return BeginOperationResult{}, err
		}
		b[6] = b[6]&15 | 64
		b[8] = b[8]&63 | 128
		id = fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
	}
	hash, err := HashArguments(in.Args)
	if err != nil {
		return BeginOperationResult{}, err
	}
	for range 5 {
		row, err := j.read(ctx, id)
		if err != nil {
			return BeginOperationResult{}, err
		}
		if row != nil {
			if row["principalId"] != in.Principal.ID || row["argsHash"] != hash || row["tool"] != in.Tool {
				return BeginOperationResult{}, ErrOperationConflict
			}
			return BeginOperationResult{row, false}, nil
		}
		t := j.stamp()
		row = Object{"id": id, "tool": in.Tool, "argsHash": hash, "principalId": in.Principal.ID, "status": "pending",
			"attempt": 1, "upstreamIdempotent": in.UpstreamIdempotent, "createdAt": t, "updatedAt": t}
		won, err := j.Store.Add(ctx, j.key(id), row, 0)
		if err != nil {
			return BeginOperationResult{}, err
		}
		if won {
			return BeginOperationResult{row, true}, nil
		}
	}
	return BeginOperationResult{}, ErrOperationConflict
}

func (j *OperationJournal) change(ctx context.Context, id string, caller *Principal, to string, patch Object, from ...string) (Object, error) {
	return j.changeAttempt(ctx, id, caller, nil, to, patch, from...)
}

func (j *OperationJournal) changeAttempt(ctx context.Context, id string, caller *Principal, expected Object, to string, patch Object, from ...string) (Object, error) {
	for range 5 {
		row, err := j.read(ctx, id)
		if err != nil {
			return nil, err
		}
		if row == nil {
			return nil, ErrUnknownOperation
		}
		if !j.may(row, caller) {
			return nil, ErrOperationOwnership
		}
		status, _ := row["status"].(string)
		if expected != nil {
			// A late worker may finish its cancelled attempt, but cannot
			// finish a new attempt started by an explicit operator retry.
			if row["id"] != expected["id"] || row["principalId"] != expected["principalId"] ||
				row["argsHash"] != expected["argsHash"] || row["tool"] != expected["tool"] ||
				fmt.Sprint(row["attempt"]) != fmt.Sprint(expected["attempt"]) {
				return nil, ErrOperationTransition
			}
			if status == to && row["reconciledAs"] == patch["reconciledAs"] && row["resultRef"] == patch["resultRef"] {
				return row, nil // concurrent reconciliation or a lost acknowledgement
			}
			cancelled := status == "cancelled" && expected["status"] == "running" && row["cancelledFrom"] == "running"
			if !cancelled && (status != expected["status"] || row["claimToken"] != expected["claimToken"]) {
				return nil, ErrOperationTransition
			}
		}
		if !slices.Contains(from, status) || to == "unknown" && status == "cancelled" && row["cancelledFrom"] != "running" {
			return nil, fmt.Errorf("%w: %s to %s", ErrOperationTransition, status, to)
		}
		next := Object{}
		for k, v := range row {
			next[k] = v
		}
		for k, v := range patch {
			next[k] = v
		}
		next["status"] = to
		next["updatedAt"] = j.stamp()
		if to != "running" {
			delete(next, "claimToken")
		}
		delete(next, "cancelledFrom")
		if to == "cancelled" && status == "running" {
			next["cancelledFrom"] = "running"
		}
		if to == "succeeded" && status == "cancelled" {
			next["lateOutcome"] = true
		}
		if to == "pending" {
			switch n := row["attempt"].(type) {
			case float64:
				next["attempt"] = int(n) + 1
			case int:
				next["attempt"] = n + 1
			default:
				return nil, errors.New("invalid journal attempt")
			}
		}
		won, err := j.Store.CompareAndSet(ctx, j.key(id), row, next, 0)
		if err != nil {
			return nil, err
		}
		if won {
			return next, nil
		}
	}
	return nil, ErrOperationTransition
}
func (j *OperationJournal) Start(ctx context.Context, id string) (Object, error) {
	claim := randomID()
	row, err := j.change(ctx, id, nil, "running", Object{"claimToken": claim}, "pending")
	if err != nil {
		// A lost Redis CAS reply may look like a conflict after a client retry.
		// Only a token from this exact attempt can confirm ownership.
		check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancel()
		if current, e := j.read(check, id); e == nil && current["status"] == "running" && current["claimToken"] == claim {
			return current, nil
		}
	}
	return row, err
}

// InterruptClaim lets the worker that won Start recover its exact snapshot.
// Pass dispatched=true once a provider may have received the request. Only
// an undispatched attempt can safely return to pending with the same hold.
func (j *OperationJournal) InterruptClaim(ctx context.Context, claim Object, dispatched bool) (bool, error) {
	id, ok := claim["id"].(string)
	if !ok || claim["status"] != "running" {
		return false, ErrOperationTransition
	}
	next := Object{}
	for key, value := range claim {
		next[key] = value
	}
	next["status"], next["updatedAt"] = "pending", j.stamp()
	delete(next, "claimToken")
	if dispatched {
		next["status"] = "unknown"
		next["error"] = "Interrupted while recording the provider outcome"
	}
	return j.Store.CompareAndSet(ctx, j.key(id), claim, next, 0)
}

// FinishClaim records a trusted worker's result for one specific attempt.
// Pass the Start snapshot to finish a dispatch, or the unknown snapshot
// to reconcile it. Repeating the same outcome is safe after a lost reply.
func (j *OperationJournal) FinishClaim(ctx context.Context, row Object, outcome, ref, detail string) (Object, error) {
	id, ok := row["id"].(string)
	if !ok || id == "" || (outcome != "succeeded" && outcome != "failed" && outcome != "unknown") {
		return nil, ErrOperationTransition
	}
	patch := Object{}
	if ref != "" {
		patch["resultRef"] = ref
	}
	if detail != "" {
		patch["error"] = detail
	}
	switch row["status"] {
	case "running":
		return j.changeAttempt(ctx, id, nil, row, outcome, patch, "running", "cancelled")
	case "pending":
		if outcome == "failed" {
			return j.changeAttempt(ctx, id, nil, row, outcome, patch, "pending")
		}
	case "cancelled":
		if outcome == "unknown" && row["cancelledFrom"] == "running" {
			return j.changeAttempt(ctx, id, nil, row, "unknown", patch, "cancelled")
		}
	case "unknown":
		if outcome != "unknown" {
			patch["reconciledAs"] = outcome
			return j.changeAttempt(ctx, id, nil, row, "reconciled", patch, "unknown")
		}
	}
	return nil, ErrOperationTransition
}

func (j *OperationJournal) Succeed(ctx context.Context, id, ref string) (Object, error) {
	patch := Object{}
	if ref != "" {
		patch["resultRef"] = ref
	}
	return j.change(ctx, id, nil, "succeeded", patch, "pending", "running", "cancelled")
}
func (j *OperationJournal) Fail(ctx context.Context, id, detail string) (Object, error) {
	return j.change(ctx, id, nil, "failed", Object{"error": detail}, "pending", "running")
}
func (j *OperationJournal) MarkUnknown(ctx context.Context, id, detail string) (Object, error) {
	patch := Object{}
	if detail != "" {
		patch["error"] = detail
	}
	return j.change(ctx, id, nil, "unknown", patch, "pending", "running", "cancelled")
}
func (j *OperationJournal) Cancel(ctx context.Context, id string, p *Principal) (Object, error) {
	return j.change(ctx, id, p, "cancelled", nil, "pending", "running")
}
func (j *OperationJournal) Reconcile(ctx context.Context, id, outcome, ref, note string) (Object, error) {
	if outcome != "failed" && outcome != "succeeded" {
		return nil, ErrOperationTransition
	}
	patch := Object{"reconciledAs": outcome}
	if ref != "" {
		patch["resultRef"] = ref
	}
	if note != "" {
		patch["error"] = note
	}
	return j.change(ctx, id, nil, "reconciled", patch, "unknown")
}
func (j *OperationJournal) Retry(ctx context.Context, id string, p *Principal, force bool) (RetryOutcome, error) {
	row, err := j.read(ctx, id)
	if err != nil {
		return RetryOutcome{}, err
	}
	if row == nil {
		return RetryOutcome{}, ErrUnknownOperation
	}
	if !j.may(row, p) {
		return RetryOutcome{}, ErrOperationOwnership
	}
	s, _ := row["status"].(string)
	var reason string
	switch {
	case s == "pending" || s == "running":
		reason = "already in flight"
	case s == "succeeded":
		reason = "already succeeded"
	case s == "unknown" && row["upstreamIdempotent"] != true && !force:
		reason = "outcome unknown; reconcile before retrying (or force if you accept the risk)"
	case s == "cancelled" && !force:
		reason = "cancelled; use force to restart it"
	case s == "reconciled" && row["reconciledAs"] == "succeeded":
		reason = "reconciled as succeeded"
	}
	if reason != "" {
		return RetryOutcome{false, row, reason}, nil
	}
	extra := Object{}
	if s == "unknown" || s == "cancelled" {
		extra["restartedFrom"] = s
	}
	next, err := j.change(ctx, id, p, "pending", extra, s)
	if err != nil {
		return RetryOutcome{}, err
	}
	reason = fmt.Sprintf("attempt %v", next["attempt"])
	if len(extra) > 0 {
		reason += "; restarted after " + s + " - the earlier attempt may already have taken effect upstream"
	}
	return RetryOutcome{true, next, reason}, nil
}

// MigrateOperations is an offline preflight. Legacy rollback is refused before
// any write when a scoped payment cannot be represented by the old reader.
func (j *OperationJournal) MigrateOperations(ctx context.Context, to string, apply bool) (Object, error) {
	src, dst := j.Prefix, j.Prefix+"op:"
	if to == "legacy" {
		src, dst = dst, src
	} else if to != "op" {
		return nil, errors.New("invalid direction")
	}
	keys, err := j.Store.List(ctx, src)
	if err != nil {
		return nil, err
	}
	blocked := []Object{}
	rows := []Object{}
	copied, skipped := 0, 0
	for _, k := range keys {
		if to == "op" && (strings.HasPrefix(k, dst) || strings.HasPrefix(k, src+"lock:")) {
			continue
		}
		id := strings.TrimPrefix(k, src)
		v, err := j.Store.Get(ctx, k)
		if err != nil {
			return nil, err
		}
		r, _ := v.(Object)
		status, ok := r["status"].(string)
		scopedPayment := to == "legacy" && strings.HasPrefix(id, "pay2:")
		if !ok || r["id"] != id {
			// A damaged record cannot establish that the provider was never called.
			if scopedPayment {
				blocked = append(blocked, Object{"key": k, "id": id, "status": "unknown", "state": "unresolved"})
			}
			skipped++
			continue
		}
		rows = append(rows, r)
		if scopedPayment {
			state := "failed"
			switch {
			case status == "pending" || status == "running":
				state = "in-flight"
			case status == "succeeded" || status == "reconciled" && r["reconciledAs"] == "succeeded":
				state = "settled"
			case status == "unknown" || status == "reconciled" && r["reconciledAs"] != "failed":
				state = "unresolved"
			}
			blocked = append(blocked, Object{"key": k, "id": id, "status": status, "state": state})
		}
	}
	if len(blocked) > 0 {
		return Object{"to": to, "applied": false, "copied": 0, "skipped": 0, "blocked": blocked}, nil
	}
	for _, r := range rows {
		id := r["id"].(string)
		old, err := j.Store.Get(ctx, dst+id)
		if err != nil {
			return nil, err
		}
		p, ok := old.(Object)
		previous, _ := p["updatedAt"].(string)
		current, _ := r["updatedAt"].(string)
		if old != nil && (!ok || p["tool"] == DowngradeFence || current <= previous) {
			skipped++
			continue
		}
		if to == "legacy" && strings.HasPrefix(id, "pay:") && r["status"] == "reconciled" && r["reconciledAs"] == "failed" {
			r["status"] = "failed"
			if r["error"] == nil {
				r["error"] = "reconciled as failed at the provider"
			}
		}
		if apply {
			if err = j.Store.Set(ctx, dst+id, r, 0); err != nil {
				return nil, err
			}
		}
		copied++
	}
	return Object{"to": to, "applied": apply, "copied": copied, "skipped": skipped, "blocked": blocked}, nil
}

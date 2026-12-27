package contract

import (
	"context"
	"reflect"
	"regexp"
	"slices"
	"sync"
)

// TransactionReply is a normalized business outcome. Return transport errors separately.
type TransactionReply struct{ Status, Reference string }

// TransactionOptions describes a disposable purchase and independent effect expectations.
// Invoke can run concurrently. Give each adapter its own transport deadline.
type TransactionOptions struct {
	Routes                   []string
	Scenario, Reference      string
	Before, After, Uncertain Object
	Invoke                   func(ctx context.Context, route, step string) (TransactionReply, error)
	Observe                  func(context.Context) (Object, error)
	Restart                  func(context.Context) error
}

// TransactionFailure never contains input, receipt or adapter error data.
type TransactionFailure struct{ Step, Stage string }

func (e *TransactionFailure) Error() string {
	return "Transaction contract failed: " + e.Step + "/" + e.Stage
}

var routeName = regexp.MustCompile("^[A-Za-z0-9._:/-]{1,64}$")
var receipt = regexp.MustCompile("^[!-~]{1,256}$")

// RunTransaction checks one race, recovery, failed or cancelled purchase.
// Use isolated adapters only. These checks write state and cannot undo effects.
func RunTransaction(ctx context.Context, test TransactionOptions) ([]string, error) {
	names := slices.Clone(test.Routes)
	setup := &TransactionFailure{"setup", "setup"}
	if len(names) < 2 || len(names) > 16 || test.Invoke == nil || test.Observe == nil {
		return nil, setup
	}
	for i, r := range names {
		if !routeName.MatchString(r) || slices.Contains(names[:i], r) {
			return nil, setup
		}
	}
	before, after := clone(test.Before), clone(test.After)
	if len(before) == 0 || len(after) == 0 {
		return nil, setup
	}
	var lost Object
	terminal := test.Scenario
	switch test.Scenario {
	case "race", "recovery":
		terminal = "succeeded"
		if !receipt.MatchString(test.Reference) || reflect.DeepEqual(before, after) {
			return nil, setup
		}
		if test.Scenario == "recovery" {
			lost = clone(test.Uncertain)
			if test.Restart == nil || len(lost) == 0 || reflect.DeepEqual(before, lost) {
				return nil, setup
			}
		}
	case "cancelled", "failed":
		if test.Reference != "" {
			return nil, setup
		}
	default:
		return nil, setup
	}
	check := func(step string, expected Object) error {
		observed, err := test.Observe(ctx)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		actual := clone(observed)
		if err != nil || len(actual) == 0 {
			return &TransactionFailure{step, "observe"}
		}
		if !reflect.DeepEqual(expected, actual) {
			return &TransactionFailure{step, "state"}
		}
		return nil
	}
	call := func(step string, targets []string, state Object, expect string) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		results := make([]TransactionReply, len(targets))
		failures := make([]error, len(targets))
		var group sync.WaitGroup
		for i, r := range targets {
			group.Go(func() { results[i], failures[i] = test.Invoke(ctx, r, step) })
		}
		group.Wait()
		if err := check(step, state); err != nil {
			return err
		}
		for _, err := range failures {
			if err != nil {
				return &TransactionFailure{step, "invoke"}
			}
		}
		bad := &TransactionFailure{step, "response"}
		settled := false
		for _, reply := range results {
			want := ""
			if reply.Status == "succeeded" {
				want = test.Reference
			}
			if reply.Reference != want {
				return bad
			}
			if expect == "pending" {
				if reply.Status != "running" && reply.Status != "unknown" {
					return bad
				}
			} else if reply.Status == expect {
				settled = true
			} else if len(targets) < 2 || reply.Status != "running" {
				return bad
			}
		}
		if !settled && expect != "pending" {
			return bad
		}
		return nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err := check("setup", before); err != nil {
		return nil, err
	}
	for _, r := range names {
		if err := call("denied", []string{r}, before, "forbidden"); err != nil {
			return nil, err
		}
	}
	if test.Scenario == "recovery" {
		if err := call("execute", names[:1], lost, "pending"); err != nil {
			return nil, err
		}
		restartErr := test.Restart(ctx)
		if err := check("restart", lost); err != nil {
			return nil, err
		}
		if restartErr != nil {
			return nil, &TransactionFailure{"restart", "invoke"}
		}
		for _, r := range names[1:] {
			if err := call("retry", []string{r}, lost, "pending"); err != nil {
				return nil, err
			}
		}
		if err := call("recover", names[1:2], after, "succeeded"); err != nil {
			return nil, err
		}
	} else {
		targets := names[:1]
		if test.Scenario == "race" {
			targets = names
		}
		if err := call("execute", targets, after, terminal); err != nil {
			return nil, err
		}
	}
	for _, r := range names {
		for _, pair := range [][2]string{{"retry", terminal}, {"altered", "conflict"}, {"denied", "forbidden"}} {
			if err := call(pair[0], []string{r}, after, pair[1]); err != nil {
				return nil, err
			}
		}
	}
	return names, nil
}

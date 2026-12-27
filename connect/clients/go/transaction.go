package main

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/contract"
	tx "github.com/bdbrown4/agentgate/sdks/go/transactions"
)

func (c *consumer) transaction(ctx context.Context, input obj) (any, error) {
	j := tx.NewJournal(c.store)
	i := input["intent"].(obj)
	intent := tx.Intent{Merchant: str(i["merchant"]), PurchaseID: str(i["purchaseId"]), Effect: str(i["effect"]), Subject: str(i["subject"]), TermsHash: str(i["termsHash"])}
	scenario, fault, outcome := str(input["scenario"]), str(input["fault"]), str(input["outcome"])
	if outcome == "" {
		outcome = "succeeded"
		if scenario == "failed" || scenario == "cancelled" {
			outcome = scenario
		}
	}
	var dispatches, lookups atomic.Int32
	var seen obj
	var record any
	invoke := func(ctx context.Context, route, step string) (contract.TransactionReply, error) {
		arg := intent
		if step == "altered" {
			arg.TermsHash = strings.Repeat("b", 64)
		}
		permit := func(context.Context) (bool, error) {
			return input["allow"] != false && (step != "denied" || fault == "bypass"), nil
		}
		provider := func(_ context.Context, context tx.Context) (tx.Resolution, error) {
			if scenario == "" {
				seen = obj{"key": context.Key, "route": context.Route}
			}
			if step == "recover" {
				lookups.Add(1)
			} else {
				dispatches.Add(1)
				if fault == "extra" {
					dispatches.Add(1)
				}
				time.Sleep(time.Millisecond * 3)
				if scenario == "recovery" || outcome == "lost" {
					return tx.Resolution{}, errors.New("private provider failure")
				}
			}
			res := tx.Resolution{Status: outcome}
			if outcome == "succeeded" {
				res.Reference = "receipt"
			}
			return res, nil
		}
		var row tx.Record
		var err error
		switch step {
		case "inspect":
			row, err = j.Inspect(ctx, arg, permit)
		case "recover":
			row, err = j.Recover(ctx, arg, permit, provider)
		default:
			row, err = j.Execute(ctx, arg, route, permit, provider)
		}
		if err != nil {
			status := strings.TrimPrefix(err.Error(), "Transaction ")
			if scenario == "" {
				record = obj{"status": status}
			}
			return contract.TransactionReply{Status: status}, nil
		}
		if scenario == "" {
			record = row
		}
		if fault == "transport" && step == "retry" {
			return contract.TransactionReply{}, errors.New("private socket error")
		}
		if fault == "pending" && step == "execute" {
			return contract.TransactionReply{Status: "running"}, nil
		}
		return contract.TransactionReply{Status: row.Status, Reference: row.Reference}, nil
	}
	if scenario == "" {
		_, err := invoke(ctx, str(input["route"]), str(input["action"]))
		return obj{"result": record, "dispatches": dispatches.Load(), "lookups": lookups.Load(), "seen": seen}, err
	}
	var names []string
	for _, name := range input["routes"].([]any) {
		names = append(names, str(name))
	}
	uncertain, _ := input["uncertain"].(obj)
	passed, err := contract.RunTransaction(ctx, contract.TransactionOptions{
		Routes: names, Scenario: scenario, Reference: str(input["reference"]),
		Before: input["before"].(obj), After: input["after"].(obj), Uncertain: uncertain,
		Invoke: invoke,
		Observe: func(context.Context) (obj, error) {
			return obj{"dispatches": dispatches.Load(), "lookups": lookups.Load()}, nil
		},
		Restart: func(context.Context) error {
			if fault == "restart" {
				return errors.New("private startup error")
			}
			j = tx.NewJournal(c.store)
			return nil
		},
	})
	if err != nil {
		return err.Error(), nil
	}
	return passed, nil
}

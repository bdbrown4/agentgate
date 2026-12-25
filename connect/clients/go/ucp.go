package main

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func (c *consumer) ucp(ctx context.Context, r obj) (any, error) {
	if r["action"] == "platform" {
		return gateway.UCPCatalogPlatform(), nil
	}
	opts := gateway.UCPOptions{Site: site, Platforms: r["platforms"].(obj)}
	if v := str(r["site"]); v != "" {
		opts.Site = v
	}
	opts.PaymentHandlers, _ = r["handlers"].(obj)
	events := []obj{}
	mode := str(r["mode"])
	if r["catalog"] == true {
		opts.Catalog = func(_ context.Context, q obj) ([]obj, error) {
			events = append(events, obj{"step": "catalog", "request": q})
			data := []obj{}
			for _, v := range r["products"].([]any) {
				data = append(data, v.(obj))
			}
			return data, nil
		}
	}
	cbs := gateway.UCPCommerce{}
	cbs.Authorize = func(_ context.Context, q *gateway.UCPRequest) (string, error) {
		b, _ := json.Marshal(q.Body)
		var body obj
		_ = json.Unmarshal(b, &body)
		event := obj{"step": "authorize", "operation": q.Operation, "platform": q.Platform, "transport": q.Transport, "method": q.Method,
			"url": q.URL, "bytes": len(q.RawBody), "body": body, "signature": q.Headers.Get("Signature")}
		if q.ID != "" {
			event["id"] = q.ID
		}
		if q.IdempotencyKey != "" {
			event["key"] = q.IdempotencyKey
		}
		events = append(events, event)
		switch mode {
		case "deny":
			return "", nil
		case "tamper":
			q.Body["changed"] = true
		case "raw":
			q.RawBody = []byte("edited")
		}
		return "alice", nil
	}
	merchant := func(_ context.Context, q *gateway.UCPRequest) (obj, error) {
		event := obj{"step": q.Operation, "principal": q.Principal, "body": q.Body}
		if q.ApprovedCheckout != nil {
			event["approved"] = q.ApprovedCheckout
		}
		events = append(events, event)
		switch mode {
		case "merchantError":
			return nil, errors.New("private details")
		case "publicError":
			return nil, &gateway.UCPError{Status: 409, Code: "out_of_stock", Message: "Item unavailable"}
		}
		return r["outputs"].(obj)[q.Operation].(obj), nil
	}
	cbs.ApproveCompletion = func(_ context.Context, q *gateway.UCPRequest, v obj) (bool, error) {
		events = append(events, obj{"step": "consent", "id": v["id"], "principal": q.Principal})
		if mode == "mutateInput" {
			q.Body["changed"] = true
		}
		if mode == "mutateTerms" {
			v["currency"] = "JPY"
		}
		return mode != "noConsent", nil
	}
	var deferred func() (obj, error)
	saved := map[string]obj{}
	fingerprints := map[string]any{}
	cbs.ExecuteOnce = func(ctx context.Context, key obj, write func() (obj, error)) (obj, error) {
		events = append(events, obj{"step": "journal", "key": key})
		if mode == "late" {
			deferred = write
		}
		if mode == "late" || mode == "replay" {
			return r["replay"].(obj), nil
		}
		k := str(key["idempotencyKey"])
		if v, ok := saved[k]; ok {
			if fingerprints[k] != key["fingerprint"] {
				return nil, &gateway.UCPError{Status: 409, Code: "conflict", Message: "Replay conflict"}
			}
			return v, nil
		}
		if mode == "double" {
			done := make(chan bool)
			go func() { _, _ = write(); done <- true }()
			defer func() { <-done }()
		}
		result, e := write()
		if e == nil {
			saved[k] = result
			fingerprints[k] = key["fingerprint"]
		}
		return result, e
	}
	resource := gateway.UCPResource{Get: merchant, Update: merchant, Create: merchant, Cancel: merchant, Complete: merchant}
	switch r["cart"] {
	case "full":
		cbs.Cart = &resource
	case "handoff":
		cbs.Cart = &gateway.UCPResource{Create: merchant}
	case "partial":
		cbs.Cart = &gateway.UCPResource{Create: merchant, Get: merchant}
	}
	if r["checkout"] == true {
		cbs.Checkout = &resource
	}
	if r["order"] == true {
		cbs.Order = &gateway.UCPResource{Get: merchant}
	}
	switch r["omit"] {
	case "executeOnce":
		cbs.ExecuteOnce = nil
	case "approveCompletion":
		cbs.ApproveCompletion = nil
	case "authorize":
		cbs.Authorize = nil
	}
	if cbs.Checkout != nil || cbs.Cart != nil || cbs.Order != nil || r["emptyCommerce"] == true {
		opts.Commerce = &cbs
	}
	if r["auth"] == true {
		opts.MCPAuth = gateway.UCPAuth{Required: true, Keys: []gateway.APIKey{{Key: "fixture"}}}
	}
	g, e := gateway.NewUCPGateway(opts)
	if e != nil {
		return obj{"invalid": true}, nil
	}
	if r["unpin"] == true {
		for _, v := range opts.Platforms {
			v.(obj)["ucp"].(obj)["version"] = "changed"
		}
	}
	results := []any{}
	for _, v := range r["requests"].([]any) {
		item, e := exchange(ctx, g, v.(obj))
		if e != nil {
			return nil, e
		}
		results = append(results, item)
	}
	if deferred != nil {
		_, e := deferred()
		kind := "unexpected"
		if e != nil {
			kind = "closed"
		}
		events = append(events, obj{"step": kind})
	}
	return obj{"events": events, "replies": results}, nil
}

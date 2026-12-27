package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/contract"
)

func readOnly(ctx context.Context, c obj) (any, error) {
	url := fmt.Sprintf("http://127.0.0.1:%d", integer(c["port"]))
	client := http.Client{Transport: &http.Transport{}, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	post := func(ctx context.Context, path string, headers map[string]string, body obj, dest any) (int, error) {
		data, err := json.Marshal(body)
		if err != nil {
			return 0, err
		}
		req, err := http.NewRequestWithContext(ctx, "POST", url+path, bytes.NewReader(data))
		if err != nil {
			return 0, err
		}
		req.Header.Set("Content-Type", "application/json")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		res, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		defer res.Body.Close()
		return res.StatusCode, json.NewDecoder(res.Body).Decode(dest)
	}
	test := contract.Options{
		Tool: "quote_cart", Input: c["input"].(obj), Expected: c["expected"].(obj),
		Observe: func(ctx context.Context) (obj, error) {
			var value obj
			status, err := post(ctx, "/state", nil, obj{}, &value)
			if status != 200 {
				return nil, fmt.Errorf("observer unavailable")
			}
			return value, err
		},
		Exchange: func(ctx context.Context, r contract.Request) (contract.Response, error) {
			var body obj
			status, err := post(ctx, r.Path, r.Headers, r.Body, &body)
			return contract.Response{Status: status, Body: body}, err
		},
		WebMCP: func(ctx context.Context, name string, input obj) (contract.Outcome, error) {
			var result contract.Outcome
			status, err := post(ctx, "/browser", nil, obj{"name": name, "input": input}, &result)
			if status != 200 {
				return contract.Outcome{}, fmt.Errorf("browser unavailable")
			}
			return result, err
		},
	}
	if c["project"] == true {
		test.Project = func(r contract.Outcome) (obj, error) {
			if r.ToolError == "insufficient stock" || r.Data["error"] == "insufficient stock" {
				return obj{"unavailable": true}, nil
			}
			data, _ := r.Data["quote"].(obj)
			return data, nil
		}
	}
	passed, err := contract.RunReadOnly(ctx, test)
	if err != nil {
		return err.Error(), nil
	}
	return passed, nil
}

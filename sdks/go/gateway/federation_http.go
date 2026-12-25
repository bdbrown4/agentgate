package gateway

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/bdbrown4/agentgate/sdks/go/internal/publicnet"
)

const fedLimit = 4 << 20

var fedStopped = errors.New("federation dispatch refused")

// Respect the exchange deadline even if host code ignores its context. An expired
// header/switch result never authorizes a late HTTP dispatch.
func fedAwait[T any](ctx context.Context, work func() (T, error)) (T, error) {
	type result struct {
		value T
		err   error
	}
	done := make(chan result, 1)
	var zero T
	if ctx.Err() != nil {
		return zero, ctx.Err()
	}
	go func() {
		defer func() {
			if recover() != nil {
				done <- result{zero, fedStopped}
			}
		}()
		v, err := work()
		done <- result{v, err}
	}()
	select {
	case r := <-done:
		if ctx.Err() != nil {
			return zero, ctx.Err()
		}
		return r.value, r.err
	case <-ctx.Done():
		return zero, ctx.Err()
	}
}
func (s *fedSource) limit() time.Duration {
	if s.timeout == 0 {
		return 10 * time.Second
	}
	return time.Duration(s.timeout) * time.Millisecond
}
func (s *fedSource) observe(op, outcome string, start time.Time) {
	data := Object{"operation": op, "outcome": outcome, "durationMs": time.Since(start).Milliseconds(), "at": evidenceTime()}
	if op != "startup" {
		s.update(Object{"lastExchange": data})
	}
	if sink := s.controls.OnEvent; sink != nil {
		m := Object{"operation": op, "outcome": outcome, "durationMs": data["durationMs"], "protocol": s.protocol, "namespace": s.Namespace}
		go func() { defer func() { _ = recover() }(); sink(m) }()
	}
}
func (c FederationControls) permit(ctx context.Context) error {
	if c.Check == nil {
		if c.Enabled != nil && !*c.Enabled {
			return fedStopped
		}
		return ctx.Err()
	}
	ok, err := fedAwait(ctx, func() (bool, error) { return c.Check(ctx) })
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || !ok {
		return fedStopped
	}
	return nil
}
func fedStart(parent context.Context, sources []*fedSource) bool {
	c := sources[0].controls
	if c.Enabled == nil && c.Check == nil {
		return true
	}
	limit := 10 * time.Second
	for _, s := range sources {
		limit = min(limit, s.limit())
	}
	start := time.Now()
	ctx, cancel := context.WithTimeout(parent, limit)
	defer cancel()
	outcome := "allowed"
	if c.permit(ctx) != nil {
		outcome = "blocked"
		if ctx.Err() != nil {
			outcome = "timeout"
		}
	}
	for _, s := range sources {
		s.update(Object{"lastSwitch": Object{"at": evidenceTime(), "outcome": outcome}})
		if outcome != "allowed" {
			s.observe("startup", outcome, start)
		}
	}
	return outcome == "allowed"
}
func (s *fedSource) authorize(ctx context.Context) error {
	err := s.controls.permit(ctx)
	if (s.controls.Check != nil || s.controls.Enabled != nil) && ctx.Err() == nil {
		result := "allowed"
		if err != nil {
			result = "blocked"
		}
		s.update(Object{"lastSwitch": Object{"at": evidenceTime(), "outcome": result}})
	}
	return err
}
func (s *fedSource) dispatch(ctx context.Context, method string, params Object, headers map[string]string) (Object, http.Header, error) {
	url, verb, id := s.URL, "POST", ""
	var data []byte
	switch method {
	case "card":
		url = s.card
		verb = "GET"
	case "close":
		verb = "DELETE"
	default:
		msg := Object{"jsonrpc": "2.0", "method": method, "params": params}
		if method != "notifications/initialized" {
			id = randomID()
			msg["id"] = id
		}
		data = jsonBytes(msg)
		if data == nil {
			return nil, nil, invalidFederation
		}
	}
	req, err := http.NewRequestWithContext(ctx, verb, url, bytes.NewReader(data))
	if err != nil {
		return nil, nil, err
	}
	if s.Headers != nil {
		if err = s.authorize(ctx); err != nil {
			return nil, nil, err
		}
		service, e := fedAwait(ctx, func() (http.Header, error) { return s.Headers(ctx) })
		if e != nil {
			return nil, nil, e
		}
		for name, values := range service {
			if strings.HasPrefix(strings.ToLower(name), "mcp-param-") {
				continue
			}
			switch strings.ToLower(name) {
			case "host", "connection", "content-length", "transfer-encoding", "cookie", "proxy-authorization", "mcp-session-id", "mcp-protocol-version", "mcp-method", "mcp-name", "a2a-version":
				continue
			}
			for _, value := range values {
				req.Header.Add(name, value)
			}
		}
	}
	if verb == "POST" {
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("Content-Type", "application/json")
	} else if verb == "GET" {
		req.Header.Set("Accept", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if e := s.authorize(ctx); e != nil {
		return nil, nil, e
	}
	res, e := s.client.Do(req)
	if e != nil {
		return nil, nil, e
	}
	defer res.Body.Close()
	if verb == "DELETE" && (res.StatusCode == http.StatusNotFound || res.StatusCode == http.StatusMethodNotAllowed) {
		// Legacy MCP sessions may have expired or not support explicit close.
		return nil, res.Header, nil
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, nil, invalidFederation
	}
	if verb == "DELETE" || method == "notifications/initialized" {
		return nil, res.Header, nil
	}
	doc, e := fedRead(res, id)
	return doc, res.Header, e
}
func (s *fedSource) exchange(parent context.Context, method string, params Object, headers map[string]string) (Object, http.Header, error) {
	start := time.Now()
	limit := s.limit()
	if method == "close" {
		limit = min(limit, 1500*time.Millisecond)
	}
	ctx, cancel := context.WithTimeout(parent, limit)
	defer cancel()
	type result struct {
		v Object
		h http.Header
	}
	r, err := fedAwait(ctx, func() (result, error) { v, h, e := s.dispatch(ctx, method, params, headers); return result{v, h}, e })
	outcome := "ok"
	if err != nil {
		switch {
		case errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded):
			outcome = "timeout"
		case errors.Is(ctx.Err(), context.Canceled):
			outcome = "cancelled"
		case errors.Is(err, fedStopped) || errors.Is(err, publicnet.ErrDestination):
			outcome = "blocked"
		default:
			outcome = "failed"
		}
		err = errors.New("federation request failed for " + s.Namespace)
	}
	s.observe(method, outcome, start)
	return r.v, r.h, err
}

func fedRead(res *http.Response, id string) (Object, error) {
	base, _, _ := strings.Cut(res.Header.Get("content-type"), ";")
	media := strings.ToLower(strings.TrimSpace(base))
	sse := id != "" && media == "text/event-stream"
	if res.ContentLength > fedLimit || (!sse && media != "application/json" && !strings.HasSuffix(media, "+json")) {
		return nil, invalidFederation
	}
	decode := func(raw []byte) (Object, bool, error) {
		var v Object
		if !utf8.Valid(raw) || json.Unmarshal(bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf}), &v) != nil || v == nil {
			return nil, false, invalidFederation
		}
		if id == "" {
			return v, true, nil
		}
		if sse && v["id"] != id {
			return nil, false, nil
		}
		if v["jsonrpc"] != "2.0" || v["id"] != id || has(v, "error") || obj(v["result"]) == nil {
			return nil, false, invalidFederation
		}
		return obj(v["result"]), true, nil
	}
	body := io.LimitedReader{R: res.Body, N: fedLimit + 1}
	if !sse {
		raw, err := io.ReadAll(&body)
		if err != nil || body.N == 0 {
			return nil, invalidFederation
		}
		out, _, e := decode(raw)
		return out, e
	}
	reader := bufio.NewReader(&body)
	var line, frame bytes.Buffer
	afterCR := false
	for {
		b, err := reader.ReadByte()
		if err != nil && err != io.EOF || body.N == 0 {
			return nil, invalidFederation
		}
		if afterCR && b == '\n' {
			afterCR = false
			continue
		}
		afterCR = b == '\r'
		if b != '\r' && b != '\n' && err == nil {
			line.WriteByte(b)
			continue
		}
		value := line.Bytes()
		if !utf8.Valid(value) {
			return nil, invalidFederation
		}
		if bytes.HasPrefix(value, []byte("data:")) || bytes.Equal(value, []byte("data")) {
			value = bytes.TrimPrefix(bytes.TrimPrefix(value, []byte("data")), []byte(":"))
			frame.Write(bytes.TrimPrefix(value, []byte(" ")))
			frame.WriteByte('\n')
		} else if len(value) == 0 && frame.Len() > 0 || err == io.EOF && len(value) == 0 {
			if frame.Len() > 1 {
				doc, done, e := decode(frame.Bytes())
				if done || e != nil {
					return doc, e
				}
			}
			frame.Reset()
		}
		if err == io.EOF && len(value) == 0 {
			return nil, invalidFederation
		}
		line.Reset()
	}
}

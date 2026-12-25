package gateway

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

// RateLimitOptions opts into quotas. Use TrustProxy only behind a trusted proxy
// that appends the observed address. Omit Store for process-local windows.
type RateLimitOptions struct {
	Max        int64
	Window     time.Duration
	TrustProxy bool
	Store      state.Store
}
type RateDecision struct {
	OK                        bool
	Limit, Remaining, ResetAt int64
}

func (d RateDecision) Headers() http.Header {
	h := http.Header{}
	h.Set("X-RateLimit-Limit", strconv.FormatInt(d.Limit, 10))
	h.Set("X-RateLimit-Remaining", strconv.FormatInt(d.Remaining, 10))
	h.Set("X-RateLimit-Reset", strconv.FormatInt((d.ResetAt+999)/1000, 10))
	if !d.OK {
		h.Set("Retry-After", strconv.FormatInt(max(1, (d.retry()+999)/1000), 10))
	}
	return h
}
func (d RateDecision) retry() int64 { return max(0, d.ResetAt-time.Now().UnixMilli()) }

type rateBucket struct{ count, reset, sequence int64 }
type RateLimiter struct {
	opts     RateLimitOptions
	mu       sync.Mutex
	local    map[string]rateBucket
	checking map[string]int64
	seq      int64
	workers  chan struct{}
}

func NewRateLimiter(o RateLimitOptions) (*RateLimiter, error) {
	if o.Max == 0 {
		o.Max = 120
	}
	if o.Window == 0 {
		o.Window = time.Minute
	}
	if o.Max < 1 || o.Window < time.Millisecond {
		return nil, errors.New("rate limit needs a positive maximum and window")
	}
	return &RateLimiter{opts: o, local: make(map[string]rateBucket), checking: make(map[string]int64), workers: make(chan struct{}, 64)}, nil
}
func (l *RateLimiter) decision(count, reset int64) RateDecision {
	return RateDecision{count <= l.opts.Max, l.opts.Max, max(0, l.opts.Max-count), reset}
}

// CheckLocal spends one request in the local window starting with the first request.
func (l *RateLimiter) CheckLocal(key string) RateDecision { return l.spendLocal(key, 1) }
func (l *RateLimiter) spendLocal(key string, units int) RateDecision {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now().UnixMilli()
	b := l.local[key]
	if b.reset <= now {
		l.seq++
		b = rateBucket{reset: now + l.opts.Window.Milliseconds(), sequence: l.seq}
	}
	b.count += int64(units)
	l.local[key] = b
	if len(l.local) > 10000 {
		var oldest string
		var seq = l.seq + 1
		for k, other := range l.local {
			if other.reset <= now {
				delete(l.local, k)
			} else if other.sequence < seq && k != key {
				seq = other.sequence
				oldest = k
			}
		}
		if len(l.local) > 10000 {
			delete(l.local, oldest)
		}
	}
	return l.decision(b.count, b.reset)
}

// CheckShared uses an atomic, aligned counter. A store outage falls back to local limits.
func (l *RateLimiter) CheckShared(ctx context.Context, key string) RateDecision {
	return l.spend(ctx, key, 1)
}
func (l *RateLimiter) spend(ctx context.Context, key string, units int) RateDecision {
	if l.opts.Store == nil {
		return l.spendLocal(key, units)
	}
	select {
	case l.workers <- struct{}{}:
	default:
		return RateDecision{false, l.opts.Max, 0, time.Now().UnixMilli() + 1000}
	}
	now, window := time.Now().UnixMilli(), l.opts.Window.Milliseconds()
	start := now - now%window
	reset := start + window
	ttl := time.Duration((reset-now+999)/1000+1) * time.Second
	index := fmt.Sprintf("rate:%s:%d", key, start)
	// A backend that disregards context cancellation may keep its slot but
	// cannot starve all requests or launch unbounded goroutines.
	ctx, stop := context.WithTimeout(ctx, 500*time.Millisecond)
	defer stop()
	type outcome struct {
		count int64
		err   error
	}
	result := make(chan outcome, 1)
	go func() {
		defer func() {
			<-l.workers
			if recover() != nil {
				result <- outcome{err: errors.New("rate store failure")}
			}
		}()
		n, err := chargeWindow(ctx, l.opts.Store, index, ttl, units)
		result <- outcome{n, err}
	}()
	select {
	case r := <-result:
		if r.err == nil {
			return l.decision(r.count, reset)
		}
		if errors.Is(r.err, errWindowBusy) {
			return RateDecision{false, l.opts.Max, 0, reset}
		}
	case <-ctx.Done():
	}
	return l.spendLocal(key, units)
}

var errWindowBusy = errors.New("contended rate window")

// Reserve all units in one operation. A concurrent single Incr invalidates
// the batch CAS, so a racing request cannot admit a partial batch.
func chargeWindow(ctx context.Context, store state.Store, key string, ttl time.Duration, units int) (int64, error) {
	if units == 1 {
		return store.Incr(ctx, key, ttl)
	}
	for range 64 {
		prev, err := store.Get(ctx, key)
		if err != nil {
			return 0, err
		}
		value := epoch(prev) + int64(units)
		var won bool
		if prev == nil {
			won, err = store.Add(ctx, key, value, ttl)
		} else {
			won, err = store.CompareAndSet(ctx, key, prev, value, ttl)
		}
		if err != nil || won {
			return value, err
		}
	}
	return 0, errWindowBusy
}

func rateAddress(v string) string {
	raw := strings.TrimSpace(v)
	if host, _, err := net.SplitHostPort(raw); err == nil {
		raw = host
	}
	if ip, err := netip.ParseAddr(strings.TrimSuffix(strings.TrimPrefix(raw, "["), "]")); err == nil {
		return ip.Unmap().String()
	}
	return raw
}
func (l *RateLimiter) clientAddress(r *http.Request) string {
	ip := rateAddress(r.RemoteAddr)
	if l.opts.TrustProxy {
		vals := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
		for i := len(vals) - 1; i >= 0; i-- {
			if value := strings.TrimSpace(vals[i]); value != "" {
				return rateAddress(value)
			}
		}
		if real := strings.TrimSpace(r.Header.Get("X-Real-IP")); real != "" {
			ip = rateAddress(real)
		}
	}
	return ip
}
func (l *RateLimiter) address(r *http.Request) string {
	ip := l.clientAddress(r)
	if ip == "" {
		return "unattributed"
	}
	return "ip:" + ip
}
func (l *RateLimiter) verified(r *http.Request, p *Principal, gated bool, address string, units int) RateDecision {
	key := address
	if gated && credential(r) != "" {
		key = "failed:" + address
		if p != nil && !p.Anonymous && p.ID != "" {
			key = fmt.Sprintf("principal:%x", sha256.Sum256([]byte(p.ID)))
		}
	}
	return l.spend(r.Context(), key, units)
}
func (l *RateLimiter) Check(r *http.Request, p *Principal, gated bool) (http.Header, bool) {
	d := l.verified(r, p, gated, l.address(r), 1)
	return d.Headers(), d.OK
}
func (l *RateLimiter) admit(g *Gateway, r *http.Request, gated bool, units int) (*Principal, RateDecision, error) {
	address, token := l.address(r), credential(r)
	bucket := address
	if token != "" {
		digest := sha256.Sum256([]byte(token))
		for _, k := range g.keys {
			if subtle.ConstantTimeCompare(k.digest[:], digest[:]) == 1 {
				bucket = "key:" + hex.EncodeToString(digest[:8])
				break
			}
		}
	}
	if !gated || token == "" || bucket != address {
		d := l.spend(r.Context(), bucket, units)
		if d.OK && gated {
			p, err := g.identify(r)
			return p, d, err
		}
		return nil, d, nil
	}
	// Bound concurrent (including remote) verification without spending a valid
	// principal's quota on invalid credentials from the same network.
	capacity := int64(64)
	if address != "unattributed" {
		capacity = min(capacity, l.opts.Max)
	}
	l.mu.Lock()
	if l.checking[address] >= capacity {
		l.mu.Unlock()
		return nil, RateDecision{false, l.opts.Max, 0, time.Now().UnixMilli() + 1000}, nil
	}
	l.checking[address]++
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		l.checking[address]--
		if l.checking[address] == 0 {
			delete(l.checking, address)
		}
		l.mu.Unlock()
	}()
	p, err := g.identify(r)
	if err != nil {
		return nil, RateDecision{}, err
	}
	return p, l.verified(r, p, true, address, units), nil
}

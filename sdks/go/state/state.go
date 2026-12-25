// Package state implements the gateway's shared JSON state contract. Every
// implementation supports atomic claims, conditional updates and single-use
// handoffs. The application owns any database handles it supplies.
package state

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"sort"
	"strconv"
	"sync"
	"time"
)

// Store uses a zero duration for an unbounded lifetime. For CompareAndSet
// it means retain the existing deadline. An existing Incr window never slides.
// Get and Take return (nil,nil) when the record is absent or has expired.
type Store interface {
	TakeIsAtomic() bool
	Get(context.Context, string) (any, error)
	Set(context.Context, string, any, time.Duration) error
	Delete(context.Context, string) error
	Take(context.Context, string) (any, error)
	Add(context.Context, string, any, time.Duration) (bool, error)
	CompareAndSet(context.Context, string, any, any, time.Duration) (bool, error)
	Incr(context.Context, string, time.Duration) (int64, error)
	List(context.Context, string) ([]string, error)
	Clear(context.Context) error
}

// BatchReader is an optional store acceleration. Missing and expired keys are
// omitted. Results need not be a transactionally consistent snapshot.
type BatchReader interface {
	GetMany(context.Context, []string) (map[string]any, error)
}

// GetMany reads a group of keys. Existing custom stores continue to work
// without implementing BatchReader.
func GetMany(ctx context.Context, store Store, keys []string) (map[string]any, error) {
	if batch, ok := store.(BatchReader); ok {
		return batch.GetMany(ctx, keys)
	}
	out := make(map[string]any, len(keys))
	for _, key := range keys {
		v, err := store.Get(ctx, key)
		if err != nil {
			return nil, err
		}
		if v != nil {
			out[key] = v
		}
	}
	return out, nil
}

func millis(ttl time.Duration) (int64, error) {
	if ttl < 0 {
		return 0, errors.New("negative state TTL")
	}
	if ttl == 0 {
		return 0, nil
	}
	return max(int64(1), ttl.Round(time.Millisecond).Milliseconds()), nil
}

func encode(value any) (string, error) {
	var b bytes.Buffer
	encoder := json.NewEncoder(&b)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return "", err
	}
	return string(bytes.TrimSuffix(b.Bytes(), []byte("\n"))), nil
}

func decode(raw string) (any, error) {
	var value any
	err := json.Unmarshal([]byte(raw), &value)
	return value, err
}

// Match different object key orders and escape conventions without permitting
// coercion. Compare the original bytes again in the atomic storage operation.
func matches(raw string, expected any) (bool, error) {
	wanted, err := encode(expected)
	if err != nil {
		return false, err
	}
	if raw == wanted {
		return true, nil
	}
	a, err := decode(raw)
	if err != nil {
		return false, err
	}
	b, err := decode(wanted)
	return reflect.DeepEqual(a, b), err
}

type entry struct {
	raw     string
	expires time.Time
	timer   *time.Timer
}

// MemoryStore is safe for concurrent callers in one process.
type MemoryStore struct {
	mu   sync.Mutex
	data map[string]*entry
	now  func() time.Time
}

// NewMemoryStore returns an empty store. Dispose releases pending timers.
func NewMemoryStore() *MemoryStore      { return &MemoryStore{data: map[string]*entry{}, now: time.Now} }
func (*MemoryStore) TakeIsAtomic() bool { return true }
func (s *MemoryStore) remove(key string) {
	if item := s.data[key]; item != nil && item.timer != nil {
		item.timer.Stop()
	}
	delete(s.data, key)
}

func (s *MemoryStore) live(key string) *entry {
	old := s.data[key]
	if old != nil && !old.expires.IsZero() && !s.now().Before(old.expires) {
		s.remove(key)
		return nil
	}
	return old
}

func (s *MemoryStore) put(key, raw string, ttl time.Duration, retain bool) error {
	n, err := millis(ttl)
	if err != nil {
		return err
	}
	if old := s.data[key]; retain && old != nil && n == 0 {
		old.raw = raw
		return nil
	}
	s.remove(key)
	item := &entry{raw: raw}
	s.data[key] = item
	if n != 0 {
		period := time.Duration(n) * time.Millisecond
		item.expires = s.now().Add(period)
		item.timer = time.AfterFunc(period, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			// An expiration from a previous write cannot erase a renewal.
			if s.data[key] == item {
				delete(s.data, key)
			}
		})
	}
	return nil
}

func (s *MemoryStore) Get(ctx context.Context, key string) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if item := s.live(key); item != nil {
		return decode(item.raw)
	}
	return nil, nil
}

func (s *MemoryStore) GetMany(ctx context.Context, keys []string) (map[string]any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	raw := make(map[string]string, len(keys))
	s.mu.Lock()
	for _, key := range keys {
		if item := s.live(key); item != nil {
			raw[key] = item.raw
		}
	}
	s.mu.Unlock()
	out := make(map[string]any, len(raw))
	for key, data := range raw {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		v, err := decode(data)
		if err != nil {
			return nil, err
		}
		out[key] = v
	}
	return out, nil
}

func (s *MemoryStore) Set(ctx context.Context, key string, value any, ttl time.Duration) error {
	raw, err := encode(value)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	return s.put(key, raw, ttl, false)
}

func (s *MemoryStore) Delete(ctx context.Context, key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	s.remove(key)
	return nil
}

func (s *MemoryStore) Take(ctx context.Context, key string) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if item := s.live(key); item != nil {
		s.remove(key)
		return decode(item.raw)
	}
	return nil, nil
}

func (s *MemoryStore) Add(ctx context.Context, key string, value any, ttl time.Duration) (bool, error) {
	raw, err := encode(value)
	if err != nil {
		return false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if s.live(key) != nil {
		return false, nil
	}
	err = s.put(key, raw, ttl, false)
	return err == nil, err
}

func (s *MemoryStore) CompareAndSet(ctx context.Context, key string, expected, value any, ttl time.Duration) (bool, error) {
	raw, err := encode(value)
	if err != nil {
		return false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return false, err
	}
	old := s.live(key)
	if old == nil {
		return false, nil
	}
	same, err := matches(old.raw, expected)
	if err != nil || !same {
		return false, err
	}
	err = s.put(key, raw, ttl, true)
	return err == nil, err
}

func (s *MemoryStore) Incr(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	n := int64(0)
	if old := s.live(key); old != nil {
		var err error
		n, err = strconv.ParseInt(old.raw, 10, 64)
		if err != nil || n == 1<<63-1 {
			return 0, errors.New("invalid state counter")
		}
		ttl = 0
	}
	n++
	return n, s.put(key, strconv.FormatInt(n, 10), ttl, true)
}

func (s *MemoryStore) List(ctx context.Context, prefix string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	keys := []string{}
	for k := range s.data {
		if len(k) >= len(prefix) && k[:len(prefix)] == prefix && s.live(k) != nil {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	return keys, nil
}

func (s *MemoryStore) Clear(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	for key := range s.data {
		s.remove(key)
	}
	return nil
}

// Dispose stops idle expiry. Live reads still enforce deadlines.
func (s *MemoryStore) Dispose() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, item := range s.data {
		if item.timer != nil {
			item.timer.Stop()
		}
	}
}

func (s *MemoryStore) Prune() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	before := len(s.data)
	for k := range s.data {
		s.live(k)
	}
	return before - len(s.data)
}

func (s *MemoryStore) RetainedEntries() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.data)
}

var _ Store = (*MemoryStore)(nil)

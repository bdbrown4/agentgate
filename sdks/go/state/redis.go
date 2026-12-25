package state

import (
	"context"
	"errors"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// RedisStore uses one standalone Redis namespace. SCAN accepts glob characters,
// but StateStore prefixes are always literal.
type RedisStore struct {
	client redis.Cmdable
	prefix string
}

// NewRedisStore uses agentgate: by default. Supply a unique, nonempty namespace
// when sharing a server. The application owns the client.
func NewRedisStore(client redis.Cmdable, prefix string) *RedisStore {
	if prefix == "" {
		prefix = "agentgate:"
	}
	return &RedisStore{client, prefix}
}

func (*RedisStore) TakeIsAtomic() bool { return true }

func (s *RedisStore) Get(ctx context.Context, key string) (any, error) {
	data, err := s.client.Get(ctx, s.prefix+key).Result()
	if errors.Is(err, redis.Nil) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return decode(data)
}

func (s *RedisStore) GetMany(ctx context.Context, keys []string) (map[string]any, error) {
	out := make(map[string]any, len(keys))
	for group := range slices.Chunk(keys, 512) {
		batch := make([]string, len(group))
		for i, key := range group {
			batch[i] = s.prefix + key
		}
		raw, err := s.client.MGet(ctx, batch...).Result()
		if err != nil {
			return nil, err
		}
		if len(raw) != len(group) {
			return nil, errors.New("incomplete Redis batch")
		}
		for i, item := range raw {
			if item == nil {
				continue
			}
			text, ok := item.(string)
			if !ok {
				return nil, errors.New("invalid Redis batch value")
			}
			v, err := decode(text)
			if err != nil {
				return nil, err
			}
			out[group[i]] = v
		}
	}
	return out, nil
}

func (s *RedisStore) Set(ctx context.Context, key string, value any, ttl time.Duration) error {
	v, err := encode(value)
	if err != nil {
		return err
	}
	n, err := millis(ttl)
	if err != nil {
		return err
	}
	return s.client.Set(ctx, s.prefix+key, v, time.Duration(n)*time.Millisecond).Err()
}

func (s *RedisStore) Delete(ctx context.Context, key string) error {
	return s.client.Del(ctx, s.prefix+key).Err()
}

const consume = `local v=redis.call('GET',KEYS[1])
if v then redis.call('DEL',KEYS[1]) end
return v`

func (s *RedisStore) Take(ctx context.Context, key string) (any, error) {
	data, err := s.client.Eval(ctx, consume, []string{s.prefix + key}).Text()
	if errors.Is(err, redis.Nil) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return decode(data)
}

func (s *RedisStore) Add(ctx context.Context, key string, value any, ttl time.Duration) (bool, error) {
	v, err := encode(value)
	if err != nil {
		return false, err
	}
	n, err := millis(ttl)
	if err != nil {
		return false, err
	}
	return s.client.SetNX(ctx, s.prefix+key, v, time.Duration(n)*time.Millisecond).Result()
}

const replace = `if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
if ARGV[3]=='0' then redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL')
else redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3]) end
return 1`

func (s *RedisStore) CompareAndSet(ctx context.Context, key string, expected, value any, ttl time.Duration) (bool, error) {
	name := s.prefix + key
	old, err := s.client.Get(ctx, name).Result()
	if errors.Is(err, redis.Nil) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	same, err := matches(old, expected)
	if err != nil || !same {
		return false, err
	}
	v, err := encode(value)
	if err != nil {
		return false, err
	}
	n, err := millis(ttl)
	if err != nil {
		return false, err
	}
	done, err := s.client.Eval(ctx, replace, []string{name}, old, v, strconv.FormatInt(n, 10)).Int64()
	return done == 1, err
}

const increment = `local n=redis.call('INCR',KEYS[1])
if n==1 and ARGV[1]~='0' then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end
return n`

func (s *RedisStore) Incr(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	n, err := millis(ttl)
	if err != nil {
		return 0, err
	}
	return s.client.Eval(ctx, increment, []string{s.prefix + key}, strconv.FormatInt(n, 10)).Int64()
}

var escapeGlob = strings.NewReplacer(`\`, `\\`, "*", `\*`, "?", `\?`, "[", `\[`, "]", `\]`)

func (s *RedisStore) scan(ctx context.Context, prefix string, process func([]string) error) error {
	var cursor uint64
	start := s.prefix + prefix
	pattern := escapeGlob.Replace(start) + "*"
	for {
		keys, next, err := s.client.Scan(ctx, cursor, pattern, 128).Result()
		if err != nil {
			return err
		}
		valid := keys[:0]
		for _, key := range keys {
			if strings.HasPrefix(key, start) {
				valid = append(valid, key)
			}
		}
		if len(valid) > 0 {
			if err = process(valid); err != nil {
				return err
			}
		}
		if next == 0 {
			return nil
		}
		cursor = next
	}
}

func (s *RedisStore) List(ctx context.Context, prefix string) ([]string, error) {
	found := map[string]struct{}{}
	err := s.scan(ctx, prefix, func(keys []string) error {
		for _, key := range keys {
			found[strings.TrimPrefix(key, s.prefix)] = struct{}{}
		}
		return nil
	})
	keys := make([]string, 0, len(found))
	for k := range found {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys, err
}

func (s *RedisStore) Clear(ctx context.Context) error {
	return s.scan(ctx, "", func(keys []string) error {
		for len(keys) > 0 {
			n := min(len(keys), 128)
			if err := s.client.Del(ctx, keys[:n]...).Err(); err != nil {
				return err
			}
			keys = keys[n:]
		}
		return nil
	})
}

var _ Store = (*RedisStore)(nil)

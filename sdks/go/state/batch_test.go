package state

import (
	"context"
	"database/sql"
	"fmt"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	_ "modernc.org/sqlite"
)

type batchRedis struct {
	redis.Cmdable
	calls int
}

func (r *batchRedis) MGet(ctx context.Context, keys ...string) *redis.SliceCmd {
	r.calls++
	values := make([]any, len(keys))
	for i, key := range keys {
		if key == "test:512" {
			values[i] = `{"available":true}`
		}
	}
	return redis.NewSliceResult(values, nil)
}

func TestBatchReadsAndSQLExpiry(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	ctx := t.Context()
	sqlite, err := NewSQLiteStore(ctx, db, "")
	if err != nil {
		t.Fatal(err)
	}
	mem := NewMemoryStore()
	defer mem.Dispose()
	r := new(batchRedis)
	rs := NewRedisStore(r, "test:")
	keys := make([]string, 513)
	for i := range keys {
		keys[i] = fmt.Sprint(i)
	}
	for _, s := range []Store{mem, sqlite, rs} {
		if s != rs {
			if err := s.Set(ctx, "512", map[string]any{"available": true}, time.Hour); err != nil {
				t.Fatal(err)
			}
		}
		out, err := GetMany(ctx, s, keys)
		if err != nil || len(out) != 1 || out["512"].(map[string]any)["available"] != true {
			t.Fatal(out, err)
		}
	}
	if r.calls != 2 {
		t.Fatal(r.calls)
	}
	if _, err = db.ExecContext(ctx, `INSERT INTO agentgate_state(key,value,expires_at) VALUES ('finished','{}',1),('renewed','{}',1)`); err != nil {
		t.Fatal(err)
	}
	if err := sqlite.Set(ctx, "renewed", "alive", time.Hour); err != nil {
		t.Fatal(err)
	}
	for range 128 {
		if _, err := sqlite.Incr(ctx, "traffic", time.Minute); err != nil {
			t.Fatal(err)
		}
	}
	var n int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM agentgate_state WHERE key='finished'`).Scan(&n); err != nil || n != 0 {
		t.Fatal(n, err)
	}
	if value, err := sqlite.Get(ctx, "renewed"); err != nil || value != "alive" {
		t.Fatal(value, err)
	}
}

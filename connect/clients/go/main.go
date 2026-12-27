// This private package exercises the public Go SDK as a consumer.
package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/redis/go-redis/v9"
	_ "modernc.org/sqlite"
)

type obj = map[string]any
type consumer struct {
	store state.Store
	close func() error
}

func (c *consumer) stop() {
	if c.close != nil {
		_ = c.close()
		c.close = nil
	}
}
func (c *consumer) open(ctx context.Context, backend, ns string) (bool, error) {
	c.stop()
	var err error
	switch backend {
	case "memory":
		c.store = state.NewMemoryStore()
	case "postgres", "sqlite":
		driver, dsn := "pgx", os.Getenv("AGENTGATE_TEST_POSTGRES_URL")
		if backend == "sqlite" {
			driver = "sqlite"
			dsn = os.Getenv("AGENTGATE_TEST_SQLITE") + "?_pragma=busy_timeout(10000)"
		}
		db, e := sql.Open(driver, dsn)
		if e != nil {
			return false, e
		}
		db.SetMaxOpenConns(4)
		c.close = db.Close
		if backend == "sqlite" {
			c.store, err = state.NewSQLiteStore(ctx, db, ns)
		} else {
			c.store, err = state.NewPostgresStore(ctx, db, ns)
		}
	case "redis":
		options, e := redis.ParseURL(os.Getenv("AGENTGATE_TEST_REDIS_URL"))
		if e != nil {
			return false, e
		}
		client := redis.NewClient(options)
		c.close = client.Close
		c.store = state.NewRedisStore(client, ns+":")
	default:
		return false, errors.New("unknown backend")
	}
	if err != nil {
		return false, err
	}
	return c.store.TakeIsAtomic(), nil
}
func str(x any) string  { v, _ := x.(string); return v }
func integer(x any) int { v, _ := x.(float64); return int(v) }
func (c *consumer) command(ctx context.Context, call obj) (any, error) {
	key, v := str(call["key"]), call["value"]
	ttl := time.Duration(integer(call["ttlMs"])) * time.Millisecond
	switch str(call["op"]) {
	case "journal":
		return c.journal(ctx, call)
	case "transaction":
		return c.transaction(ctx, call)
	case "contract":
		return readOnly(ctx, call)
	case "policy":
		return c.policy(ctx, call)
	case "approval":
		return c.approval(ctx, call)
	case "rate":
		return c.rate(ctx, call)
	case "auth":
		return c.auth(ctx, call)
	case "oauth":
		return c.oauth(ctx, call)
	case "tasks":
		return c.tasks(ctx, call)
	case "markup":
		return c.markup(ctx, call)
	case "links":
		return c.links(ctx, call)
	case "traffic":
		return c.traffic(ctx, call)
	case "guides":
		return c.guides(ctx, call)
	case "openapi":
		return c.openapi(ctx, call)
	case "plugin":
		return c.plugin(ctx, call)
	case "routing":
		return c.routing(ctx, call)
	case "governance":
		return c.governance(ctx, call)
	case "federation":
		return c.federation(ctx, call)
	case "ucp":
		return c.ucp(ctx, call)
	case "money":
		return c.money(ctx, call)
	case "payments":
		return c.payments(ctx, call)
	case "acp":
		return c.acp(ctx, call)
	case "ap2":
		return c.ap2(ctx, call)
	case "mpp":
		return c.mpp(ctx, call)
	case "schema":
		return c.schema(ctx, call)
	case "lifecycle":
		return c.lifecycle(ctx, call)
	case "host":
		return c.host(ctx, call)
	case "cancel":
		return c.cancel(ctx, call)
	case "open":
		return c.open(ctx, str(call["store"]), str(call["namespace"]))
	case "race":
		n := integer(call["count"])
		req := call["request"].(obj)
		results := make([]any, n)
		errs := make([]error, n)
		var group sync.WaitGroup
		for i := range n {
			group.Go(func() { results[i], errs[i] = c.command(ctx, req) })
		}
		group.Wait()
		return results, errors.Join(errs...)
	case "get":
		return c.store.Get(ctx, key)
	case "set":
		return nil, c.store.Set(ctx, key, v, ttl)
	case "delete":
		return nil, c.store.Delete(ctx, key)
	case "take":
		return c.store.Take(ctx, key)
	case "incr":
		return c.store.Incr(ctx, key, ttl)
	case "add":
		return c.store.Add(ctx, key, v, ttl)
	case "compare":
		return c.store.CompareAndSet(ctx, key, call["expected"], v, ttl)
	case "list":
		return c.store.List(ctx, key)
	case "clear":
		return nil, c.store.Clear(ctx)
	default:
		return nil, errors.New("unknown command")
	}
}
func main() {
	c := &consumer{}
	defer c.stop()
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, 1024), 4<<20)
	output := json.NewEncoder(os.Stdout)
	for input.Scan() {
		var call obj
		if json.Unmarshal(input.Bytes(), &call) != nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		result, err := c.command(ctx, call)
		cancel()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			_ = output.Encode(obj{"error": fmt.Sprintf("%T", err)})
		} else if err = output.Encode(obj{"result": result}); err != nil {
			panic(err)
		}
	}
}

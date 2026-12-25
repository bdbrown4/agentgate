package state

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

var identifier = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)

// SQLStore runs atomic DML against an application-owned database/sql pool.
// Each gateway namespace must have its own table. Clear deletes that table's rows.
type SQLStore struct {
	db     *sql.DB
	table  string
	sqlite bool
	writes atomic.Uint64
}

// NewSQLiteStore requires SQLite 3.35+ and a driver supporting ?N placeholders.
// For a file, configure a busy timeout on every connection in the supplied pool.
func NewSQLiteStore(ctx context.Context, db *sql.DB, table string) (*SQLStore, error) {
	return newSQL(ctx, db, table, true)
}

// NewPostgresStore accepts PostgreSQL database/sql drivers such as pgx/stdlib.
func NewPostgresStore(ctx context.Context, db *sql.DB, table string) (*SQLStore, error) {
	return newSQL(ctx, db, table, false)
}

func newSQL(ctx context.Context, db *sql.DB, table string, sqlite bool) (*SQLStore, error) {
	if table == "" {
		table = "agentgate_state"
	}
	if db == nil || !identifier.MatchString(table) {
		return nil, errors.New("invalid state pool or table name")
	}
	s := &SQLStore{db: db, table: table, sqlite: sqlite}
	if !sqlite {
		found, err := s.tableExists(ctx)
		if err != nil {
			return nil, err
		}
		if found {
			return s, nil
		}
	}
	_, err := db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS `+table+` (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)`)
	if err != nil {
		// PostgreSQL can report catalog conflicts when workers create the
		// same table concurrently. Confirm the table before accepting one.
		var pg interface{ SQLState() string }
		if !sqlite && errors.As(err, &pg) && slices.Contains([]string{"23505", "42P07", "42710"}, pg.SQLState()) {
			if found, checkErr := s.tableExists(ctx); checkErr == nil && found {
				return s, nil
			}
		}
		return nil, err
	}
	return s, nil
}

func (s *SQLStore) tableExists(ctx context.Context) (bool, error) {
	var found bool
	err := s.db.QueryRowContext(ctx, `SELECT to_regclass($1) IS NOT NULL`, s.table).Scan(&found)
	return found, err
}

// Best-effort expiry sweep for counters and tasks that are never read again.
// The outer predicate prevents a concurrent renewal from being removed.
func (s *SQLStore) sweep(ctx context.Context) {
	if s.writes.Add(1)%128 != 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	_, _ = s.db.ExecContext(ctx, s.stmt(`DELETE FROM {t} WHERE expires_at<=$1 AND key IN
		(SELECT key FROM {t} WHERE expires_at<=$1 LIMIT 256)`), time.Now().UnixMilli())
}
func (*SQLStore) TakeIsAtomic() bool { return true }

func (s *SQLStore) stmt(query string) string {
	if s.sqlite {
		query = strings.ReplaceAll(query, "$", "?")
	}
	return strings.ReplaceAll(query, "{t}", s.table)
}

func deadline(now int64, d time.Duration) (any, error) {
	v, err := millis(d)
	if v == 0 || err != nil {
		return nil, err
	}
	return now + v, nil
}

func (s *SQLStore) raw(ctx context.Context, key string) (string, error) {
	var value string
	var expires sql.NullInt64
	err := s.db.QueryRowContext(ctx, s.stmt(`SELECT value,expires_at FROM {t} WHERE key=$1`), key).Scan(&value, &expires)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if expires.Valid && expires.Int64 <= time.Now().UnixMilli() {
		// Match the old deadline so cleanup cannot delete a concurrent renewal.
		_, err = s.db.ExecContext(ctx, s.stmt(`DELETE FROM {t} WHERE key=$1 AND expires_at=$2`), key, expires.Int64)
		return "", err
	}
	return value, nil
}

func (s *SQLStore) Get(ctx context.Context, key string) (any, error) {
	v, err := s.raw(ctx, key)
	if v == "" || err != nil {
		return nil, err
	}
	return decode(v)
}

func (s *SQLStore) GetMany(ctx context.Context, keys []string) (map[string]any, error) {
	out := make(map[string]any, len(keys))
	for group := range slices.Chunk(keys, 512) {
		marks := make([]string, len(group))
		args := make([]any, len(group)+1)
		args[0] = time.Now().UnixMilli()
		for i, key := range group {
			marks[i] = "$" + strconv.Itoa(i+2)
			args[i+1] = key
		}
		rows, err := s.db.QueryContext(ctx, s.stmt(`SELECT key,value FROM {t} WHERE (expires_at IS NULL OR expires_at>$1) AND key IN (`+strings.Join(marks, ",")+`)`), args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var key, raw string
			if err = rows.Scan(&key, &raw); err != nil {
				break
			}
			if out[key], err = decode(raw); err != nil {
				break
			}
		}
		if closeErr := rows.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return nil, err
		}
		if err = rows.Err(); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (s *SQLStore) Set(ctx context.Context, key string, value any, ttl time.Duration) error {
	s.sweep(ctx)
	v, err := encode(value)
	if err != nil {
		return err
	}
	end, err := deadline(time.Now().UnixMilli(), ttl)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, s.stmt(`INSERT INTO {t} (key,value,expires_at) VALUES ($1,$2,$3)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at`), key, v, end)
	return err
}

func (s *SQLStore) Delete(ctx context.Context, key string) error {
	_, err := s.db.ExecContext(ctx, s.stmt(`DELETE FROM {t} WHERE key=$1`), key)
	return err
}
func (s *SQLStore) Take(ctx context.Context, key string) (any, error) {
	var raw string
	err := s.db.QueryRowContext(ctx, s.stmt(`DELETE FROM {t} WHERE key=$1 AND (expires_at IS NULL OR expires_at>$2)
        RETURNING value`), key, time.Now().UnixMilli()).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return decode(raw)
}

func (s *SQLStore) changed(ctx context.Context, sqlText string, args ...any) (bool, error) {
	var key string
	err := s.db.QueryRowContext(ctx, s.stmt(sqlText), args...).Scan(&key)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func (s *SQLStore) Add(ctx context.Context, key string, value any, ttl time.Duration) (bool, error) {
	s.sweep(ctx)
	v, err := encode(value)
	if err != nil {
		return false, err
	}
	now := time.Now().UnixMilli()
	end, err := deadline(now, ttl)
	if err != nil {
		return false, err
	}
	return s.changed(ctx, `INSERT INTO {t} (key,value,expires_at) VALUES ($1,$2,$3)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires_at=excluded.expires_at
        WHERE {t}.expires_at IS NOT NULL AND {t}.expires_at<=$4 RETURNING key`, key, v, end, now)
}

func (s *SQLStore) CompareAndSet(ctx context.Context, key string, expected, value any, ttl time.Duration) (bool, error) {
	s.sweep(ctx)
	old, err := s.raw(ctx, key)
	if err != nil || old == "" {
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
	now := time.Now().UnixMilli()
	end, err := deadline(now, ttl)
	if err != nil {
		return false, err
	}
	return s.changed(ctx, `UPDATE {t} SET value=$3, expires_at=COALESCE($5,expires_at)
        WHERE key=$1 AND value=$2 AND (expires_at IS NULL OR expires_at>$4) RETURNING key`, key, old, v, now, end)
}

func (s *SQLStore) Incr(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	s.sweep(ctx)
	now := time.Now().UnixMilli()
	end, err := deadline(now, ttl)
	if err != nil {
		return 0, err
	}
	var v string
	err = s.db.QueryRowContext(ctx, s.stmt(`INSERT INTO {t} (key,value,expires_at) VALUES ($1,'1',$3)
        ON CONFLICT(key) DO UPDATE SET
        value=CASE WHEN {t}.expires_at IS NOT NULL AND {t}.expires_at<=$2 THEN '1'
                   ELSE CAST(CAST({t}.value AS BIGINT)+1 AS TEXT) END,
        expires_at=CASE WHEN {t}.expires_at IS NOT NULL AND {t}.expires_at<=$2
                         THEN excluded.expires_at ELSE {t}.expires_at END RETURNING value`), key, now, end).Scan(&v)
	if err != nil {
		return 0, err
	}
	return strconv.ParseInt(v, 10, 64)
}

func (s *SQLStore) List(ctx context.Context, prefix string) ([]string, error) {
	predicate := "starts_with(key,$1)"
	if s.sqlite {
		predicate = "substr(key,1,length($1))=$1"
	}
	rows, err := s.db.QueryContext(ctx, s.stmt(`SELECT key FROM {t} WHERE `+predicate+` AND
        (expires_at IS NULL OR expires_at>$2)`), prefix, time.Now().UnixMilli())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var key string
		if err = rows.Scan(&key); err != nil {
			return nil, err
		}
		out = append(out, key)
	}
	sort.Strings(out)
	return out, rows.Err()
}

func (s *SQLStore) Clear(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, s.stmt(`DELETE FROM {t}`))
	return err
}

var _ Store = (*SQLStore)(nil)

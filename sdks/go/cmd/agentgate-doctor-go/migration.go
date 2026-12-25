package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"

	ag "github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/state"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/redis/go-redis/v9"
	_ "modernc.org/sqlite"
)

const migrationUsage = "operations-migrate --store sqlite|redis|postgres --to op|legacy [--file PATH | --url-env NAME | --url URL] [--prefix operations:] [--apply]"

func parseMigration(args []string) (map[string]string, bool) {
	options := make(map[string]string)
	for i := 0; i < len(args); i++ {
		name, value, assigned := strings.Cut(args[i], "=")
		if _, present := options[name]; present {
			return nil, false
		}
		switch name {
		case "--apply":
			if assigned {
				return nil, false
			}
			value = "true"
		case "--store", "--to", "--file", "--url", "--url-env", "--prefix":
			if !assigned {
				i++
				if i >= len(args) || strings.HasPrefix(args[i], "-") {
					return nil, false
				}
				value = args[i]
			}
			if value == "" {
				return nil, false
			}
		default:
			return nil, false
		}
		options[name] = value
	}
	if to := options["--to"]; to != "op" && to != "legacy" {
		return nil, false
	}
	kind := options["--store"]
	if kind == "sqlite" {
		return options, options["--file"] != "" && options["--url"] == "" && options["--url-env"] == ""
	}
	if options["--file"] != "" || (options["--url"] == "") == (options["--url-env"] == "") {
		return nil, false
	}
	if env := options["--url-env"]; env != "" {
		options["--url"] = os.Getenv(env)
	}
	u, err := url.Parse(options["--url"])
	if err != nil || u.Hostname() == "" || u.Fragment != "" {
		return nil, false
	}
	return options, kind == "redis" && (u.Scheme == "redis" || u.Scheme == "rediss") || kind == "postgres" && (u.Scheme == "postgresql" || u.Scheme == "postgres")
}

func migrateStore(ctx context.Context, o map[string]string) (ag.Object, error) {
	var s state.Store
	var err error
	switch o["--store"] {
	case "sqlite", "postgres":
		driver, dsn := "pgx", o["--url"]
		if o["--store"] == "sqlite" {
			// Use a filesystem path, never a caller-supplied DSN. mode=rw
			// prevents an accidental create even if the path disappears.
			path, e := filepath.Abs(o["--file"])
			if e != nil {
				return nil, e
			}
			info, e := os.Stat(path)
			if e != nil || !info.Mode().IsRegular() {
				return nil, errors.New("expected an existing SQLite journal file")
			}
			path = filepath.ToSlash(path)
			if !strings.HasPrefix(path, "/") {
				path = "/" + path
			}
			driver, dsn = "sqlite", (&url.URL{Scheme: "file", Path: path, RawQuery: "mode=rw"}).String()
		}
		db, e := sql.Open(driver, dsn)
		if e != nil {
			return nil, e
		}
		defer db.Close()
		db.SetMaxOpenConns(1)
		if driver == "sqlite" {
			s, err = state.NewSQLiteStore(ctx, db, "agentgate_state")
		} else {
			s, err = state.NewPostgresStore(ctx, db, "agentgate_state")
		}
	case "redis":
		redisOptions, e := redis.ParseURL(o["--url"])
		if e != nil {
			return nil, e
		}
		client := redis.NewClient(redisOptions)
		defer client.Close()
		s = state.NewRedisStore(client, "agentgate:")
	default:
		return nil, errors.New("unknown backend")
	}
	if err != nil {
		return nil, err
	}
	journal := ag.NewOperationJournal(s)
	if prefix := o["--prefix"]; prefix != "" {
		journal.Prefix = prefix
	}
	return journal.MigrateOperations(ctx, o["--to"], o["--apply"] != "")
}

func migrationCommand(args []string) int {
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		fmt.Println(migrationUsage)
		return 0
	}
	options, ok := parseMigration(args)
	if !ok {
		fmt.Fprintln(os.Stderr, migrationUsage)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	result, err := migrateStore(ctx, options)
	if err != nil {
		fmt.Fprintln(os.Stderr, "operations-migrate: check the selected store, access and connection settings.")
		return 1
	}
	if blocked := result["blocked"].([]ag.Object); len(blocked) > 0 {
		counts := map[string]int{}
		for _, entry := range blocked {
			counts[entry["state"].(string)]++
		}
		fmt.Fprintln(os.Stderr, "REFUSED: this journal cannot be rolled back to 2.0.1. Nothing was written.")
		fmt.Fprintf(os.Stderr, "%d payment operation(s) were created by this version (%d settled, %d unresolved, %d in flight, %d failed).\n", len(blocked), counts["settled"], counts["unresolved"], counts["in-flight"], counts["failed"])
		fmt.Fprintln(os.Stderr, "A legacy payment could be captured again. Keep the current version and fix forward.")
		return 3
	}
	lead, aux, direction := "dry run:", "would be ", "2.0.1 -> op:"
	if result["applied"] == true {
		lead, aux = "migrated", ""
	}
	if result["to"] == "legacy" {
		direction = "op: -> 2.0.1"
	}
	fmt.Printf("%s %d record(s) %scopied, %d skipped, direction %s\n", lead, result["copied"], aux, result["skipped"], direction)
	if result["applied"] != true {
		fmt.Println("nothing written; re-run with --apply once every instance is stopped")
	}
	return 0
}

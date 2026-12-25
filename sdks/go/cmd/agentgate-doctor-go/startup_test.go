package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestNoTargetFailsAndHelpSucceeds(t *testing.T) {
	if run(nil) != 2 || run([]string{"doctor"}) != 2 || run([]string{"help"}) != 0 || run([]string{"--help"}) != 0 {
		t.Fatal("expected usage without a target to fail")
	}
}

func TestMissingMigrationFileIsNeverCreated(t *testing.T) {
	name := filepath.Join(t.TempDir(), "missing.sqlite")
	for _, apply := range []string{"", "true"} {
		_, err := migrateStore(t.Context(), map[string]string{"--store": "sqlite", "--file": name, "--to": "op", "--apply": apply})
		if err == nil {
			t.Fatal("missing journal accepted")
		}
		if _, e := os.Stat(name); !os.IsNotExist(e) {
			t.Fatalf("created missing journal: %v", e)
		}
	}
	path := filepath.Join(t.TempDir(), "journal #1.sqlite")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := migrateStore(t.Context(), map[string]string{"--store": "sqlite", "--file": path, "--to": "op"}); err != nil {
		t.Fatal(err)
	}
}

func TestListenerHonorsAddressFamily(t *testing.T) {
	for _, addr := range []string{"127.0.0.1", "0.0.0.0"} {
		if listenerNetwork(addr) != "tcp4" {
			t.Fatalf("IPv4 listener %s is dual stack", addr)
		}
	}
	for _, addr := range []string{"::1", "::"} {
		if listenerNetwork(addr) != "tcp6" {
			t.Fatalf("IPv6 listener %s is dual stack", addr)
		}
	}
}

func TestSignalDrainsActiveHandler(t *testing.T) {
	for _, tc := range []struct {
		name     string
		grace    time.Duration
		timedOut bool
	}{{"drain", 3 * time.Second, false}, {"deadline", 30 * time.Millisecond, true}} {
		t.Run(tc.name, func(t *testing.T) {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer ln.Close()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			entered, draining, finish := make(chan struct{}), make(chan struct{}), make(chan struct{})
			server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				close(entered)
				select {
				case <-finish:
					_, _ = io.WriteString(w, "finished")
				case <-r.Context().Done():
				}
			})}
			defer server.Close()
			server.RegisterOnShutdown(func() { close(draining) })
			done := make(chan error, 1)
			go func() { done <- serve(ctx, server, ln, tc.grace) }()
			got := make(chan string, 1)
			go func() {
				client := http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
				res, e := client.Get("http://" + ln.Addr().String())
				if e != nil {
					got <- ""
					return
				}
				defer res.Body.Close()
				b, _ := io.ReadAll(res.Body)
				got <- string(b)
			}()
			select {
			case <-entered:
			case <-time.After(2 * time.Second):
				t.Fatal("handler did not start")
			}
			cancel()
			select {
			case <-draining:
			case <-time.After(2 * time.Second):
				t.Fatal("shutdown did not start")
			}
			if !tc.timedOut {
				close(finish)
			}
			err = <-done
			body := <-got
			if tc.timedOut {
				if !errors.Is(err, context.DeadlineExceeded) || body != "" {
					t.Fatalf("expected shutdown deadline, got %v %q", err, body)
				}
			} else if err != nil || body != "finished" {
				t.Fatalf("active request was interrupted: %v %q", err, body)
			}
		})
	}
}

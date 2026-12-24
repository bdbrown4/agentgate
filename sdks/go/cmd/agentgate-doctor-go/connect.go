package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/internal/standalone"
)

const connectUsage = "connect <config.json> [--validate | --check] [--host IP] [--port N]"

func listen(ctx context.Context, handler http.Handler, host string, port int) error {
	ln, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return err
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 65536, ErrorLog: log.New(io.Discard, "", 0)}
	fmt.Println("AgentGate Connect listening on", ln.Addr())
	ended := make(chan error, 1)
	go func() { ended <- server.Serve(ln) }()
	select {
	case <-ctx.Done():
		drain, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		return server.Shutdown(drain)
	case err := <-ended:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func connectCommand(args []string) int {
	usage := func() int { fmt.Fprintln(os.Stderr, connectUsage); return 1 }
	fail := func() int {
		fmt.Fprintln(os.Stderr, "agentgate connect: check configuration, selected contracts, service credentials, addresses and listen port.")
		return 1
	}
	host, path, port, mode := "127.0.0.1", "", 0, ""
	for i := 0; i < len(args); i++ {
		key, value, assigned := strings.Cut(args[i], "=")
		switch key {
		case "-h", "--help":
			fmt.Println(connectUsage)
			return 0
		case "--validate", "--check":
			if assigned || mode != "" {
				return usage()
			}
			mode = key
		case "--host", "--port":
			if !assigned {
				i++
				if i == len(args) {
					return usage()
				}
				value = args[i]
			}
			if key == "--host" {
				if net.ParseIP(value) == nil {
					return usage()
				}
				host = value
			} else {
				n, err := strconv.Atoi(value)
				if err != nil || n < 1 || n > 65535 {
					return usage()
				}
				port = n
			}
		default:
			if strings.HasPrefix(key, "-") || path != "" {
				return usage()
			}
			path = args[i]
		}
	}
	if path == "" {
		return usage()
	}
	plan, err := standalone.Load(path, mode == "--validate")
	if err != nil {
		return fail()
	}
	if mode == "--validate" {
		fmt.Println("Connect configuration valid. Credentials and upstreams were not checked.")
		return 0
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if port == 0 {
		port = plan.Port
	}
	gateway, err := plan.Gateway(ctx, host, port)
	if err != nil {
		return fail()
	}
	if mode == "--check" {
		fmt.Println("Connect discovery passed. No business tools or API operations called.")
		return 0
	}
	if err = listen(ctx, gateway, host, port); err != nil {
		return fail()
	}
	return 0
}

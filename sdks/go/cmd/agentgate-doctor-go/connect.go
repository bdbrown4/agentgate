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

	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"github.com/bdbrown4/agentgate/sdks/go/internal/standalone"
)

const connectUsage = "connect <config.json> [--validate | --check] [--host IP] [--port N]"

func gatewayServer(handler *gateway.Gateway) *http.Server {
	server := &http.Server{
		Handler: handler, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second,
		IdleTimeout: 60 * time.Second, MaxHeaderBytes: 65536, ErrorLog: log.New(io.Discard, "", 0),
	}
	server.RegisterOnShutdown(handler.MCP.Shutdown)
	return server
}

func listenerNetwork(host string) string {
	if net.ParseIP(host).To4() != nil {
		return "tcp4"
	}
	return "tcp6"
}

func listen(ctx context.Context, handler *gateway.Gateway, host string, port int, grace time.Duration) error {
	// An IPv4 wildcard must not silently expose a second, IPv6 listener.
	ln, err := net.Listen(listenerNetwork(host), net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return err
	}
	server := gatewayServer(handler)
	return serve(ctx, server, ln, grace)
}

func serve(ctx context.Context, server *http.Server, ln net.Listener, grace time.Duration) error {
	fmt.Println("AgentGate Connect listening on", ln.Addr())
	ended := make(chan error, 1)
	go func() { ended <- server.Serve(ln) }()
	select {
	case <-ctx.Done():
		drain, stop := context.WithTimeout(context.Background(), grace)
		defer stop()
		if err := server.Shutdown(drain); err != nil {
			_ = server.Close()
			return err
		}
		return nil
	case err := <-ended:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func connectCommand(args []string) int {
	usage := func() int { fmt.Fprintln(os.Stderr, connectUsage); return 1 }
	fail := func(message string) int {
		if message == "" {
			message = "Startup failed. Check the selected contracts, service credentials, addresses and listen port."
		}
		fmt.Fprintln(os.Stderr, "agentgate connect:", message)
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
					return fail("Expected an IP address for --host")
				}
				host = value
			} else {
				n, err := strconv.Atoi(value)
				if err != nil || n < 1 || n > 65535 {
					return fail("Expected a port between 1 and 65535")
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
		return fail(standalone.ConfigMessage(err))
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
		return fail("Discovery failed. Check the selected contracts, addresses and service credentials.")
	}
	if mode == "--check" {
		fmt.Println("Connect discovery passed. No business tools or API operations called.")
		return 0
	}
	if err = listen(ctx, gateway, host, port, plan.DrainTimeout); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return fail("Shutdown deadline reached while waiting for active requests.")
		}
		var networkError *net.OpError
		if errors.As(err, &networkError) && networkError.Op == "listen" {
			return fail("Could not bind the selected listen address and port.")
		}
		return fail("")
	}
	return 0
}

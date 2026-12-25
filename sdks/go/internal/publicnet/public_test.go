package publicnet

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"testing"
)

func TestRejectNonPublicDNSBeforeDial(t *testing.T) {
	for _, answer := range []string{"127.0.0.1", "::1", "::ffff:127.0.0.1", "192.168.1.1", "169.254.1.2", "fc00::1"} {
		for _, mixed := range []bool{false, true} {
			var lookedUp, opened int
			lookup := func(ctx context.Context, network, host string) ([]netip.Addr, error) {
				lookedUp++
				if network != "ip" || host != "federation.invalid" {
					t.Fatal(network, host)
				}
				addrs := []netip.Addr{netip.MustParseAddr(answer)}
				if mixed {
					addrs = append([]netip.Addr{netip.MustParseAddr("2001:4860::1")}, addrs...)
				}
				return addrs, nil
			}
			// Neither branch can open a real socket or consult system DNS.
			open := func(context.Context, string, string) (net.Conn, error) {
				opened++
				return nil, errors.New("unexpected dial")
			}
			_, err := dialPinned(t.Context(), "tcp", "federation.invalid:443", lookup, open)
			if !errors.Is(err, ErrDestination) || lookedUp != 1 || opened != 0 {
				t.Fatal(answer, mixed, err, lookedUp, opened)
			}
		}
	}
}

// Package publicnet restricts new outbound connections to public addresses.
// The TLS client still validates the original URL's host name.
package publicnet

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"time"
)

var restricted = func() []netip.Prefix {
	var list []netip.Prefix
	for _, s := range []string{
		"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
		"192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
		"::/96", "::ffff:0:0:0/96", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8", "2001::/32", "2001:db8::/32", "2002::/16", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64",
	} {
		list = append(list, netip.MustParsePrefix(s))
	}
	return list
}()

func Allowed(ip netip.Addr) bool {
	if !ip.IsValid() || ip.Zone() != "" || !ip.IsGlobalUnicast() {
		return false
	}
	ip = ip.Unmap()
	for _, prefix := range restricted {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

var ErrDestination = errors.New("expected a public HTTPS address")

func dial(ctx context.Context, network, address string) (net.Conn, error) {
	return dialPinned(ctx, network, address, net.DefaultResolver.LookupNetIP, new(net.Dialer).DialContext)
}

func dialPinned(ctx context.Context, network, address string, lookup func(context.Context, string, string) ([]netip.Addr, error), open func(context.Context, string, string) (net.Conn, error)) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, ErrDestination
	}
	answers, err := lookup(ctx, "ip", host)
	if err != nil || len(answers) == 0 {
		return nil, ErrDestination
	}
	for _, ip := range answers {
		if !Allowed(ip) {
			return nil, ErrDestination
		}
	}
	for _, ip := range answers {
		// Do not resolve the name again after the check.
		conn, err := open(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	return nil, ErrDestination
}

type onlyHTTPS struct{ *http.Transport }

func (t onlyHTTPS) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Scheme != "https" || r.URL.User != nil || r.URL.Hostname() == "" || r.Host != "" && r.Host != r.URL.Host {
		return nil, ErrDestination
	}
	return t.Transport.RoundTrip(r)
}

// Client has no ambient cookies, proxy or redirect policy.
func Client(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout, Transport: onlyHTTPS{&http.Transport{MaxResponseHeaderBytes: 65536, DisableCompression: true, DialContext: dial, ForceAttemptHTTP2: true, MaxIdleConnsPerHost: 100, IdleConnTimeout: 30 * time.Second}},
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
}

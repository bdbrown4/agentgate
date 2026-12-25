package gateway

import "net/http"

// Reuse connections to configured service endpoints. In particular, never
// forward service credentials through a proxy inherited from the environment.
// A caller can opt in by providing an explicit transport.
var directTransport = func() *http.Transport {
	t := &http.Transport{ForceAttemptHTTP2: true}
	if defaults, ok := http.DefaultTransport.(*http.Transport); ok {
		t = defaults.Clone()
	}
	t.Proxy = nil
	t.MaxIdleConnsPerHost = 100
	return t
}()

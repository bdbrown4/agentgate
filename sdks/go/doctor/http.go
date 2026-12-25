package doctor

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/bdbrown4/agentgate/sdks/go/internal/publicnet"
	"golang.org/x/net/html/charset"
)

type site struct {
	originViolation         bool
	contract                *evidence
	ctx                     context.Context
	base, endpoint, session string
	client, public          *http.Client
	options                 SiteOptions
	credentials             http.Header
	denied                  int
}

func resolve(base, ref string) string {
	// Operator-supplied start URLs cannot contain query strings or
	// fragments. Published links and redirects may need a query to work.
	if ref == "" || len(ref) > 4096 || strings.Contains(ref, "\\") || base == "" && strings.ContainsAny(ref, "?#") || strings.IndexFunc(ref, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 {
		return ""
	}
	u, e := url.Parse(ref)
	if e != nil {
		return ""
	}
	if base != "" {
		b, err := url.Parse(base)
		if err != nil {
			return ""
		}
		u = b.ResolveReference(u)
	}
	if u.User != nil || u.Opaque != "" || u.Hostname() == "" || (u.Scheme != "https" && u.Scheme != "http") || strings.Contains(u.Host, "%") {
		return ""
	}
	u.Fragment, u.RawFragment = "", ""
	u.Host = strings.ToLower(u.Host)
	if u.Port() == "443" && u.Scheme == "https" || u.Port() == "80" && u.Scheme == "http" {
		u.Host = strings.TrimSuffix(u.Host, ":"+u.Port())
	}
	if u.Path == "" {
		u.Path = "/"
	}
	return u.String()
}

func origin(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

func newSite(ctx context.Context, target string, o SiteOptions, credentials http.Header) *site {
	client := &http.Client{
		Transport:     &http.Transport{MaxResponseHeaderBytes: 65536, DisableCompression: true},
		Timeout:       o.Timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}
	return &site{ctx: ctx, base: target, client: client, public: publicnet.Client(o.Timeout), options: o, credentials: credentials}
}

type page struct {
	address string // final URL after permitted redirects
	status  int
	headers http.Header
	media   string
	body    []byte
}

func (p page) document() object {
	if p.status != 200 || (p.media != "application/json" && !strings.HasSuffix(p.media, "+json")) {
		return nil
	}
	v, _ := decode(p.body, false)
	return obj(v)
}

func (s *site) fetch(target, method string, headers http.Header, anonymous, registry bool, body []byte, id int) (page, error) {
	limit := 3
	if s.options.MaxRedirects != nil {
		limit = *s.options.MaxRedirects
	}
	if registry || s.contract != nil || target == resolve(s.base, ucpPath) {
		limit = 0
	}
	for i := 0; ; i++ {
		anonymous = anonymous || origin(target) != origin(s.base)
		p, err := s.fetchOne(target, method, headers, anonymous, registry, body, id)
		if err != nil || p.status < 300 || p.status >= 400 || p.headers.Get("Location") == "" || i >= limit {
			return p, err
		}
		next := resolve(target, p.headers.Get("Location"))
		if next == "" || origin(next) != origin(target) && headers.Get("Mcp-Session-Id") != "" {
			return page{}, errProtocol
		}
		if origin(next) != origin(s.base) && !s.options.AllowCrossOrigin {
			s.originViolation = true
			return page{}, errProtocol
		}
		target = next
	}
}

func (s *site) fetchOne(target, method string, headers http.Header, anonymous, registry bool, body []byte, id int) (page, error) {
	client := s.client
	if target == "" {
		return page{}, errProtocol
	}
	if origin(target) != origin(s.base) {
		if !s.options.AllowCrossOrigin && !(anonymous && registry && method == "GET" && origin(target) == "https://registry.modelcontextprotocol.io") {
			return page{}, errProtocol
		}
		if !strings.HasPrefix(target, "https://") {
			return page{}, errProtocol
		}
		client = s.public
		anonymous = true
	}
	req, err := http.NewRequestWithContext(s.ctx, method, target, bytes.NewReader(body))
	if err != nil {
		return page{}, errProtocol
	}
	if c := s.contract; c != nil {
		if method == "POST" && c.pin != "" && c.pin != target {
			c.blocked = "MCP endpoint changed"
			return page{}, errProtocol
		}
		anonymous = anonymous || !(method == "POST" && target == c.pin || method == "GET" && target == c.card)
	}
	if !anonymous {
		req.Header = s.credentials.Clone()
	}
	for k, v := range headers {
		req.Header[k] = v
	}
	req.Header.Set("Accept-Encoding", "identity")
	res, err := client.Do(req)
	if err != nil {
		if errors.Is(err, publicnet.ErrDestination) {
			return page{}, errProtocol
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return page{}, errTimeout
		}
		return page{}, errTransport
	}
	defer res.Body.Close()
	if s.contract != nil && method == "POST" && res.StatusCode >= 300 && res.StatusCode < 400 {
		s.contract.blocked = "MCP endpoint redirected"
		return page{}, errProtocol
	}
	media, _, _ := strings.Cut(res.Header.Get("Content-Type"), ";")
	p := page{address: target, status: res.StatusCode, headers: res.Header, media: strings.ToLower(strings.TrimSpace(media))}
	inspectHTML := method == "GET" && strings.Contains(p.media, "html") && p.status >= 400
	if method == "HEAD" || (p.status != 200 && !inspectHTML) {
		return p, nil
	}
	limit := s.options.MaxResponseBytes
	// Some servers send gzip even in response to an identity request.
	// Bound both the wire and decompressed bodies, including event streams.
	wire := &io.LimitedReader{R: res.Body, N: int64(limit) + 1}
	var data io.Reader = wire
	switch strings.ToLower(strings.TrimSpace(strings.Join(res.Header.Values("Content-Encoding"), ","))) {
	case "", "identity":
	case "gzip":
		zipped, e := gzip.NewReader(wire)
		if e != nil {
			return page{}, errProtocol
		}
		defer zipped.Close()
		data = io.LimitReader(zipped, int64(limit)+1)
	default:
		return page{}, errProtocol
	}
	if id > 0 && p.media == "text/event-stream" {
		p.body, err = event(data, id, limit)
		if err != nil {
			return page{}, err
		}
	} else {
		p.body, err = io.ReadAll(data)
		if err != nil {
			return page{}, errTransport
		}
	}
	if len(p.body) > limit || wire.N <= 0 {
		return page{}, errProtocol
	}
	if p.media == "text/html" || p.media == "application/xhtml+xml" {
		_, params, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
		if enc, _ := charset.Lookup(params["charset"]); enc != nil {
			p.body, err = io.ReadAll(io.LimitReader(enc.NewDecoder().Reader(bytes.NewReader(p.body)), int64(limit)+1))
			if err != nil {
				return page{}, errProtocol
			}
		}
		p.body = bytes.ToValidUTF8(p.body, []byte("\ufffd"))
	}
	if len(p.body) > limit || !utf8.Valid(p.body) {
		return page{}, errProtocol
	}
	return p, nil
}

// Stop on the matching, delimited JSON-RPC response, even if the SSE stream
// remains open for subsequent messages.
func event(r io.Reader, id int, limits ...int) ([]byte, error) {
	limit := 512 * 1024
	if len(limits) > 0 {
		limit = limits[0]
	}
	reader := bufio.NewReader(r)
	var line, data []byte
	prevCR := false
	messageEvent := true
	for size := 1; size <= limit; size++ {
		b, err := reader.ReadByte()
		if err != nil {
			if err == io.EOF {
				return nil, errProtocol
			}
			return nil, errTransport
		}
		if prevCR && b == '\n' {
			prevCR = false
			continue
		}
		prevCR = b == '\r'
		if !prevCR && b != '\n' {
			line = append(line, b)
			continue
		}
		if len(line) == 0 {
			process := messageEvent
			messageEvent = true
			if !process || len(bytes.TrimSpace(data)) == 0 {
				data = nil
				continue
			}
			message, e := decode(data, false)
			if e != nil {
				return nil, errProtocol
			}
			v, e := unpack(message, id)
			if e != nil {
				return nil, e
			}
			if v != nil {
				return data, nil
			}
			data = nil
		}
		if bytes.HasPrefix(line, []byte("event:")) {
			kind := bytes.TrimPrefix(line[6:], []byte(" "))
			messageEvent = len(kind) == 0 || bytes.Equal(kind, []byte("message"))
		} else if bytes.Equal(line, []byte("event")) {
			messageEvent = true
		} else if bytes.HasPrefix(line, []byte("data:")) {
			data = append(data, bytes.TrimPrefix(line[5:], []byte(" "))...)
			data = append(data, '\n')
		}
		line = line[:0]
	}
	return nil, errProtocol
}

func (s *site) get(ref string, anonymous bool) page {
	p, _ := s.fetch(resolve(s.base, ref), "GET", nil, anonymous, false, nil, 0)
	return p
}

func (s *site) sessionID() string { return s.session }

func (s *site) send(envelope object, version string) (object, error) {
	method := str(envelope["method"])
	if !slices.Contains([]string{"server/discover", "initialize", "notifications/initialized", "tools/list"}, method) {
		return nil, errProtocol
	}
	headers := http.Header{}
	headers.Set("Accept", "application/json, text/event-stream")
	headers.Set("Content-Type", "application/json")
	if method == "server/discover" || version == modern {
		headers.Set("Mcp-Method", method)
		version = modern
	}
	if version != "" {
		headers.Set("Mcp-Protocol-Version", version)
	}
	if s.session != "" {
		headers.Set("Mcp-Session-Id", s.session)
	}
	payload, _ := json.Marshal(envelope)
	id, _ := envelope["id"].(int)
	p, e := s.fetch(s.endpoint, "POST", headers, false, false, payload, id)
	if e != nil {
		return nil, e
	}
	if p.status == 401 || p.status == 403 {
		s.denied = p.status
		return nil, errProtocol
	}
	if method == "server/discover" && p.status >= 400 {
		return nil, errLegacy
	}
	if id == 0 && p.status >= 200 && p.status < 300 {
		return nil, nil
	}
	if p.status != 200 || (p.media != "application/json" && p.media != "text/event-stream") {
		return nil, errProtocol
	}
	data, e := decode(p.body, false)
	if e != nil {
		return nil, errProtocol
	}
	result, e := unpack(data, id)
	if e != nil {
		return nil, e
	}
	if result == nil {
		return nil, errProtocol
	}
	if method == "initialize" {
		// The next RPC starts at the configured endpoint. A redirected peer
		// must never supply a session ID for a different origin.
		ids := p.headers.Values("Mcp-Session-Id")
		if len(ids) > 0 {
			if len(ids) != 1 || origin(p.address) != origin(s.endpoint) || len(ids[0]) == 0 || len(ids[0]) > 2048 ||
				strings.IndexFunc(ids[0], func(c rune) bool { return c < 33 || c > 126 }) >= 0 {
				return nil, errProtocol
			}
			s.session = ids[0]
		}
	}
	return result, nil
}

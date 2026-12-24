package doctor

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"github.com/bdbrown4/agentgate/sdks/go/internal/publicnet"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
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
	if ref == "" || len(ref) > 4096 || strings.ContainsAny(ref, "?#\\") || strings.IndexFunc(ref, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 {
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
	p := page{res.StatusCode, res.Header, strings.ToLower(strings.TrimSpace(media)), nil}
	inspectHTML := method == "GET" && strings.Contains(p.media, "html") && p.status >= 400
	if method == "HEAD" || (p.status != 200 && !inspectHTML) {
		return p, nil
	}
	limit := s.options.MaxResponseBytes
	data := io.LimitReader(res.Body, int64(limit)+1)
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
		if len(line) == 0 && len(data) > 0 {
			if len(bytes.TrimSpace(data)) == 0 {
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
		if bytes.HasPrefix(line, []byte("data:")) {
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
	if method == "server/discover" && slices.Contains([]int{400, 404, 405, 406, 415, 422}, p.status) {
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
		s.session = p.headers.Get("Mcp-Session-Id")
		if len(s.session) > 2048 || len(p.headers.Values("Mcp-Session-Id")) > 1 || strings.IndexFunc(s.session, func(c rune) bool { return c < 33 || c > 126 }) >= 0 {
			return nil, errProtocol
		}
	}
	return result, nil
}

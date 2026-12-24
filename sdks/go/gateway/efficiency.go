package gateway

import (
	"encoding/json"
	"errors"
	"math"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
)

// PickFields selects already-public fields. Nested values are shared.
func PickFields(value Object, fields ...string) Object {
	out := Object{}
	for _, k := range fields {
		if v, ok := value[k]; ok {
			out[k] = v
		}
	}
	return out
}

// SelectResponse calls the compact projection once for an explicit compact request.
func SelectResponse[T, C any](value T, mode string, compact func(T) C) (any, error) {
	switch mode {
	case "", "full":
		return value, nil
	case "compact":
		return compact(value), nil
	default:
		return nil, errors.New("expected a full or compact response mode")
	}
}

type EfficiencyReport struct {
	Bytes             int      `json:"bytes"`
	EstimatedTokens   int      `json:"estimatedTokens"`
	RepeatedObjects   int      `json:"repeatedObjects"`
	RepeatedImageURLs int      `json:"repeatedImageUrls"`
	TextMirror        bool     `json:"textMirror"`
	MaxBytes          *int64   `json:"maxBytes,omitempty"`
	OverBudget        bool     `json:"overBudget"`
	Recommendations   []string `json:"recommendations"`
}

const EfficiencyLimit = 4 << 20

var errTooLarge = errors.New("tool result exceeds 4 MiB, 100,000 values or 64 levels")
var errPlain = errors.New("expected finite plain JSON values")
var imageName = regexp.MustCompile(`(?i)^(?:img|image|photo|thumbnail)s?(?:[_-]?(?:url|src)s?)?$`)
var imageSuffix = regexp.MustCompile(`(?i)\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$`)

func plain(v any) string {
	return jsonwire.Canonical(v, "data", func(string, string) string { return "data" })
}

// Normalize plain maps and slices before analysis, without invoking user-defined marshalers.
type measure struct{ remaining, bytes int }

func (m *measure) visit(v reflect.Value, depth int) (any, error) {
	m.remaining--
	if depth > 64 || m.remaining < 0 || m.bytes > EfficiencyLimit {
		return nil, errTooLarge
	}
	if v.Kind() == reflect.Interface {
		v = v.Elem()
	}
	var value any
	switch v.Kind() {
	case reflect.Invalid:
	case reflect.Bool:
		value = v.Bool()
	case reflect.String:
		if v.Len() > EfficiencyLimit {
			return nil, errTooLarge
		}
		if !utf8.ValidString(v.String()) {
			return nil, errPlain
		}
		value = v.String()
	case reflect.Float64, reflect.Float32:
		f := v.Float()
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return nil, errPlain
		}
		value = f
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		value = float64(v.Int())
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		value = float64(v.Uint())
	case reflect.Map, reflect.Array, reflect.Slice:
		if v.Kind() != reflect.Array && v.IsNil() {
			m.bytes += 4
			return nil, nil
		}
		if v.Len() > m.remaining {
			return nil, errTooLarge
		}
		m.bytes += 2 + max(0, v.Len()-1)
		if v.Kind() == reflect.Map {
			if v.Type().Key().Kind() != reflect.String {
				return nil, errPlain
			}
			out := make(Object, v.Len())
			it := v.MapRange()
			for it.Next() {
				key := it.Key().String()
				if len(key) > EfficiencyLimit || !utf8.ValidString(key) {
					return nil, errPlain
				}
				m.bytes += len(plain(key)) + 1
				nested, err := m.visit(it.Value(), depth+1)
				if err != nil {
					return nil, err
				}
				out[key] = nested
			}
			return out, nil
		}
		items := make([]any, v.Len())
		for i := range items {
			nested, err := m.visit(v.Index(i), depth+1)
			if err != nil {
				return nil, err
			}
			items[i] = nested
		}
		return items, nil
	default:
		return nil, errPlain
	}
	m.bytes += len(plain(value))
	return value, nil
}
func mirrored(content any, structured Object) bool {
	attempts := 0
	for _, part := range list(content) {
		p := obj(part)
		raw := str(p["text"])
		if p["type"] != "text" || !strings.HasPrefix(strings.TrimSpace(raw), "{") {
			continue
		}
		attempts++
		if attempts > 8 {
			break
		}
		var decoded Object
		if json.Unmarshal([]byte(raw), &decoded) == nil && reflect.DeepEqual(decoded, structured) {
			return true
		}
	}
	return false
}

type repeats struct {
	ids      map[string]int
	images   map[string]bool
	repeated int
}

func (r *repeats) visit(v any, hint bool) (int, int) {
	count := 0
	var buf strings.Builder
	child := func(nested any, img bool) {
		id, n := r.visit(nested, img)
		count += n
		buf.WriteString(strconv.Itoa(id))
		buf.WriteByte(',')
	}
	switch value := v.(type) {
	case Object:
		keys := make([]string, 0, len(value))
		for k := range value {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		buf.WriteByte('{')
		for _, k := range keys {
			low := strings.ToLower(k)
			buf.WriteString(plain(k))
			buf.WriteByte(':')
			child(value[k], imageName.MatchString(k) || hint && (low == "url" || low == "href" || low == "src"))
		}
		buf.WriteByte('}')
	case []any:
		buf.WriteByte('[')
		for _, item := range value {
			child(item, hint)
		}
		buf.WriteByte(']')
	default:
		if raw, ok := v.(string); ok {
			low := strings.ToLower(raw)
			path, _, _ := strings.Cut(raw, "?")
			path, _, _ = strings.Cut(path, "#")
			if (strings.HasPrefix(low, "/") || strings.HasPrefix(low, "https://") || strings.HasPrefix(low, "http://")) && (hint || imageSuffix.MatchString(path)) {
				if r.images[raw] {
					r.repeated++
				}
				r.images[raw] = true
			}
		}
		buf.WriteString(plain(v))
	}
	key := buf.String()
	id, found := r.ids[key]
	if !found {
		id = len(r.ids)
		r.ids[key] = id
	} else if _, obj := v.(Object); obj {
		count = 1
	}
	return id, count
}

// AnalyzeToolResult counts the complete envelope, then checks structured data for duplication.
// A nil budget measures without enforcing a byte limit.
func AnalyzeToolResult(input any, maxBytes *int64) (EfficiencyReport, error) {
	report := EfficiencyReport{Recommendations: []string{}}
	if maxBytes != nil && (*maxBytes < 0 || *maxBytes > 9007199254740991) {
		return report, errors.New("invalid byte budget")
	}
	m := measure{remaining: 100000}
	v, err := m.visit(reflect.ValueOf(input), 0)
	if err != nil {
		return report, err
	}
	if m.bytes > EfficiencyLimit {
		return report, errTooLarge
	}
	report.Bytes = m.bytes
	report.EstimatedTokens = (m.bytes + 3) / 4
	if env := obj(v); env["jsonrpc"] == "2.0" && has(env, "result") {
		v = env["result"]
	}
	if payload := obj(v); obj(payload["structuredContent"]) != nil {
		v = payload["structuredContent"]
		report.TextMirror = mirrored(payload["content"], obj(v))
	}
	r := repeats{ids: map[string]int{}, images: map[string]bool{}}
	_, report.RepeatedObjects = r.visit(v, false)
	report.RepeatedImageURLs = r.repeated
	if maxBytes != nil {
		n := *maxBytes
		report.MaxBytes = &n
		report.OverBudget = int64(m.bytes) > n
	}
	if report.OverBudget {
		report.Recommendations = append(report.Recommendations, "Consider pagination or an opt-in compact response to meet the byte budget.")
	}
	if report.RepeatedObjects > 0 {
		report.Recommendations = append(report.Recommendations, "Return each repeated record once and use stable references where clients support them.")
	}
	if report.RepeatedImageURLs > 0 {
		report.Recommendations = append(report.Recommendations, "Consider moving repeated image URLs to a detail view.")
	}
	if report.TextMirror {
		report.Recommendations = append(report.Recommendations, "The JSON text mirrors structured content. Keep compatibility copies in sync when simplifying the data.")
	}
	return report, nil
}

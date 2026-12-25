package jsonwire

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"unicode/utf8"
)

var errObject = errors.New("expected a single unambiguous JSON object")

// encoding/json silently substitutes U+FFFD for unpaired UTF-16 escapes.
// Check them before decoding so signed values and member names stay exact.
func pairedEscapes(data []byte) bool {
	high := false
	for i := 0; i < len(data); i++ {
		if data[i] != '\\' || i+1 >= len(data) || data[i+1] != 'u' {
			if high {
				return false
			}
			if data[i] == '\\' {
				i++ // an escaped backslash is literal text, e.g. "\\ud800"
			}
			continue
		}
		if i+6 > len(data) {
			return false
		}
		n, err := strconv.ParseUint(string(data[i+2:i+6]), 16, 16)
		if err != nil || high != (n >= 0xdc00 && n <= 0xdfff) {
			return false
		}
		high = n >= 0xd800 && n <= 0xdbff
		i += 5
	}
	return !high
}

// StrictObject enforces one UTF-8 object, finite numbers, distinct decoded
// member names and a depth limit before any signed message is dispatched.
func StrictObject(data []byte) (map[string]any, error) {
	if !utf8.Valid(data) || !pairedEscapes(data) {
		return nil, errObject
	}
	d := json.NewDecoder(bytes.NewReader(data))
	var read func(int) (any, error)
	read = func(depth int) (any, error) {
		token, e := d.Token()
		if e != nil {
			return nil, errObject
		}
		delim, structured := token.(json.Delim)
		if !structured {
			return token, nil
		}
		if depth >= 48 {
			return nil, errObject
		}
		switch delim {
		case '{':
			row := map[string]any{}
			for d.More() {
				k, e := d.Token()
				key, ok := k.(string)
				if !ok || e != nil {
					return nil, errObject
				}
				if _, found := row[key]; found {
					return nil, errObject
				}
				if row[key], e = read(depth + 1); e != nil {
					return nil, e
				}
			}
			if end, e := d.Token(); e != nil || end != json.Delim('}') {
				return nil, errObject
			}
			return row, nil
		case '[':
			values := []any{}
			for d.More() {
				v, e := read(depth + 1)
				if e != nil {
					return nil, e
				}
				values = append(values, v)
			}
			if end, e := d.Token(); e != nil || end != json.Delim(']') {
				return nil, errObject
			}
			return values, nil
		}
		return nil, errObject
	}
	v, e := read(0)
	o, ok := v.(map[string]any)
	if e != nil || !ok {
		return nil, errObject
	}
	if _, e = d.Token(); e != io.EOF {
		return nil, errObject
	}
	return o, nil
}

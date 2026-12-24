package jsonwire

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"unicode/utf8"
)

var errObject = errors.New("expected a single unambiguous JSON object")

// StrictObject enforces one UTF-8 object, finite numbers, distinct decoded
// member names and a depth limit before any signed message is dispatched.
func StrictObject(data []byte) (map[string]any, error) {
	if !utf8.Valid(data) {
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

package main

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/bdbrown4/agentgate/sdks/go/gateway"
	"net/http"
	"strings"
)

func decodeMarkup(row any, out any) error {
	raw, err := json.Marshal(row)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}
func (c *consumer) markup(_ context.Context, r obj) (any, error) {
	out, err := markup(r)
	if err != nil {
		return obj{"invalid": true}, nil
	}
	return out, nil
}
func markup(r obj) (any, error) {
	switch r["action"] {
	case "menu", "product":
		var business gateway.CatalogBusiness
		if err := decodeMarkup(r["business"], &business); err != nil {
			return nil, err
		}
		var node obj
		var err error
		if r["action"] == "menu" {
			var items []gateway.CatalogProduct
			if err = decodeMarkup(r["items"], &items); err != nil {
				return nil, err
			}
			node, err = gateway.CatalogMenuJSONLD(business, items, str(r["menuName"]))
		} else {
			var item gateway.CatalogProduct
			if err = decodeMarkup(r["item"], &item); err != nil {
				return nil, err
			}
			node, err = gateway.CatalogProductJSONLD(business, item)
		}
		if err != nil {
			return nil, err
		}
		raw, err := gateway.SerializeJSONLD(node)
		if err != nil {
			return nil, err
		}
		var result obj
		err = json.Unmarshal([]byte(raw), &result)
		return obj{"result": result, "safe": !strings.Contains(raw, "<")}, err
	case "form":
		info := r["form"].(obj)
		var reserved []string
		if info["reservedNames"] != nil {
			reserved = stringsOf(info["reservedNames"])
		}
		f := gateway.NewWebMCPForm(str(info["name"]), str(info["description"]), info["enabled"] != false, reserved...)
		fields := []map[string]string{}
		for _, raw := range r["fields"].([]any) {
			v := raw.(obj)
			fields = append(fields, f.Field(str(v["name"]), str(v["description"]), str(v["title"])))
		}
		return obj{"form": f.Form, "fields": fields}, nil
	case "signals":
		var signals map[string]string
		if err := decodeMarkup(r["signals"], &signals); err != nil {
			return nil, err
		}
		h := http.Header{}
		if source, ok := r["headers"].(obj); ok {
			for k, v := range source {
				h.Set(k, str(v))
			}
		}
		next, err := gateway.ContentSignalHeaders(signals, h)
		result := obj{}
		for k, v := range next {
			result[strings.ToLower(k)] = v[0]
		}
		return result, err
	case "format":
		calls := 0
		value, err := gateway.SelectResponse(r["value"].(obj), str(r["mode"]), func(v obj) obj { calls++; return gateway.PickFields(v, stringsOf(r["fields"])...) })
		return obj{"calls": calls, "value": value}, err
	}
	return nil, errors.New("unknown markup operation")
}

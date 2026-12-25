package gateway

import (
	"context"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
)

const ucpMaxProduct = 4 << 20

var ucpCurrency = regexp.MustCompile(`^[A-Z]{3}$`)

func ucpLabel(v any, n int) bool {
	s := str(v)
	return strings.TrimSpace(s) != "" && len(utf16.Encode([]rune(s))) <= n
}
func ucpSnapshot(products []Object) error {
	seen := map[string]bool{}
	identify := func(s string) bool {
		if !ucpLabel(s, 256) || strings.TrimSpace(s) != s || seen[s] {
			return false
		}
		seen[s] = true
		return true
	}
	for _, p := range products {
		if !identify(str(p["id"])) || !ucpLabel(p["title"], 1024) || has(p, "description") && !ucpLabel(p["description"], 16384) {
			return errMerchant
		}
		for _, k := range []string{"image", "url"} {
			if has(p, k) && (!ucpLabel(p[k], 8192) || !ucpHTTPS(p[k], "")) {
				return errMerchant
			}
		}
		cats := list(p["categories"])
		if has(p, "categories") && cats == nil || len(cats) > 50 {
			return errMerchant
		}
		for _, v := range cats {
			if !ucpLabel(v, 256) {
				return errMerchant
			}
		}
		variants := list(p["variants"])
		if len(variants) == 0 || len(variants) > 250 {
			return errMerchant
		}
		axes := map[string]bool{}
		for _, val := range variants {
			v := obj(val)
			n, ok := numeric(v["amount"])
			_, stock := v["available"].(bool)
			if !identify(str(v["id"])) || !ucpLabel(v["title"], 1024) || !stock || !ok || n < 0 || math.Trunc(n) != n || n >= 1<<53 ||
				!ucpCurrency.MatchString(str(v["currency"])) || v["currency"] != obj(variants[0])["currency"] {
				return errMerchant
			}
			opts := list(v["options"])
			if has(v, "options") && opts == nil || len(opts) > 16 {
				return errMerchant
			}
			names := map[string]bool{}
			for _, x := range opts {
				option := obj(x)
				k := str(option["name"])
				if !ucpLabel(k, 256) || names[k] || !ucpLabel(option["label"], 256) {
					return errMerchant
				}
				names[k] = true
				axes[k] = true
			}
			if len(axes) > 16 {
				return errMerchant
			}
		}
	}
	return nil
}
func ucpFits(v Object, selected []any, skip string) bool {
	for _, item := range selected {
		field := obj(item)
		if field["name"] == skip {
			continue
		}
		if !slices.ContainsFunc(list(v["options"]), func(x any) bool { return obj(x)["name"] == field["name"] && obj(x)["label"] == field["label"] }) {
			return false
		}
	}
	return true
}
func ucpAxes(p Object, selected []any) []Object {
	var names []string
	labels := map[string][]string{}
	variants := list(p["variants"])
	for _, v := range variants {
		for _, opt := range list(obj(v)["options"]) {
			key, label := str(obj(opt)["name"]), str(obj(opt)["label"])
			if _, ok := labels[key]; !ok {
				names = append(names, key)
			}
			if !slices.Contains(labels[key], label) {
				labels[key] = append(labels[key], label)
			}
		}
	}
	var axes []Object
	for _, k := range names {
		stock := map[string]bool{}
		if selected != nil {
			for _, v := range variants {
				if !ucpFits(obj(v), selected, k) {
					continue
				}
				for _, opt := range list(obj(v)["options"]) {
					if obj(opt)["name"] == k {
						label := str(obj(opt)["label"])
						stock[label] = stock[label] || obj(v)["available"] == true
					}
				}
			}
		}
		values := []Object{}
		for _, label := range labels[k] {
			field := Object{"label": label}
			if selected != nil {
				v, ok := stock[label]
				field["exists"] = ok
				field["available"] = v
			}
			values = append(values, field)
		}
		axes = append(axes, Object{"name": k, "values": values})
	}
	return axes
}

func ucpLabels(rows []any) []Object {
	out := []Object{}
	for _, x := range rows {
		out = append(out, Object{"name": obj(x)["name"], "label": obj(x)["label"]})
	}
	return out
}
func ucpProject(p Object, variants []Object, selected []any, ids map[string]bool) (Object, int, error) {
	all := list(p["variants"])
	money := func(n any) Object { return Object{"amount": n, "currency": obj(all[0])["currency"]} }
	description := func(item Object) Object {
		if has(p, "description") {
			return Object{"plain": p["description"]}
		}
		return Object{"plain": item["title"]}
	}
	lo, hi := math.Inf(1), 0.0
	for _, v := range all {
		n, _ := numeric(obj(v)["amount"])
		lo = min(lo, n)
		hi = max(hi, n)
	}
	out := Object{"id": p["id"], "title": p["title"], "description": description(p),
		"price_range": Object{"min": money(lo), "max": money(hi)}, "variants": []any{}}
	if has(p, "url") {
		out["url"] = p["url"]
	}
	if has(p, "image") {
		out["media"] = []Object{{"type": "image", "url": p["image"], "alt_text": p["title"]}}
	}
	if cats := list(p["categories"]); len(cats) > 0 {
		c := []Object{}
		for _, x := range cats {
			c = append(c, Object{"value": x})
		}
		out["categories"] = c
	}
	if axes := ucpAxes(p, selected); len(axes) > 0 {
		out["options"] = axes
	}
	if selected != nil {
		out["selected"] = ucpLabels(selected)
	}
	n := len(responseJSON(out))
	if n == 0 || n > ucpMaxProduct {
		return nil, 0, errMerchant
	}
	rows := []Object{}
	for i, v := range variants {
		item := Object{"id": v["id"], "title": v["title"], "description": description(v), "price": money(v["amount"]), "availability": Object{"available": v["available"]}}
		if opts := list(v["options"]); len(opts) > 0 {
			item["options"] = ucpLabels(opts)
		}
		if ids != nil {
			src := []Object{}
			if i == 0 && ids[str(p["id"])] {
				src = append(src, Object{"id": p["id"], "match": "featured"})
			}
			if ids[str(v["id"])] {
				src = append(src, Object{"id": v["id"], "match": "exact"})
			}
			item["inputs"] = src
		}
		part := responseJSON(item)
		if part == nil {
			return nil, 0, errMerchant
		}
		n += len(part)
		if i != 0 {
			n++
		}
		if n > ucpMaxProduct {
			return nil, 0, errMerchant
		}
		rows = append(rows, item)
	}
	out["variants"] = rows
	return out, n, nil
}

func ucpDetail(p Object, items []Object, b Object) (Object, error) {
	selected := list(b["selected"])
	var matches []Object
	for _, v := range items {
		if v["id"] == b["id"] {
			selected = append([]any{}, list(v["options"])...)
			matches = append(matches, v)
			for _, other := range items {
				if other["id"] != v["id"] && ucpFits(other, selected, "") {
					matches = append(matches, other)
				}
			}
			break
		}
	}
	if len(matches) == 0 {
		if selected == nil {
			selected = append([]any{}, list(items[0]["options"])...)
		} else {
			selected = slices.Clone(selected)
		}
		order := asStrings(b["preferences"])
		for _, s := range selected {
			if key := str(obj(s)["name"]); !slices.Contains(order, key) {
				order = append(order, key)
			}
		}
		for i := len(order); i >= 0; i-- {
			for _, v := range items {
				if ucpFits(v, selected, "") {
					matches = append(matches, v)
				}
			}
			if len(matches) > 0 || i == 0 {
				break
			}
			selected = slices.DeleteFunc(selected, func(s any) bool { return obj(s)["name"] == order[i-1] })
		}
	}
	item, _, e := ucpProject(p, matches, selected, nil)
	return Object{"product": item}, e
}

func (g *UCPGateway) runCatalog(ctx context.Context, op ucpOperation, b Object) (Object, error) {
	invalid := func(msg string) error { return &UCPError{400, "invalid_request", msg} }
	lookup := op.name == "lookup_catalog"
	if lookup && len(list(b["ids"])) > 50 {
		return nil, &UCPError{400, "request_too_large", "Provide at most 50 identifiers."}
	}
	if e := Validate(op.schema, b, false); e != nil {
		text := e.Error()
		if strings.HasSuffix(text, ": not allowed") {
			text = "Unexpected catalog field."
		}
		return nil, invalid(strings.NewReplacer(": anyOf", ": must match at least one schema in anyOf", ": pattern mismatch", ": does not match pattern").Replace(text))
	}
	f := obj(b["filters"])
	price := obj(f["price"])
	low, _ := numeric(price["min"])
	high, ok := numeric(price["max"])
	if !ok {
		high = math.Inf(1)
	}
	if low > high {
		return nil, invalid("Minimum price exceeds maximum price.")
	}
	names := map[string]bool{}
	for _, s := range list(b["selected"]) {
		k := str(obj(s)["name"])
		if names[k] {
			return nil, invalid("Select each option name at most once.")
		}
		names[k] = true
	}
	q := Object{}
	if has(b, "query") {
		q["query"] = strings.TrimSpace(str(b["query"]))
	}
	products, e := g.catalog(ctx, q)
	if e != nil {
		return nil, e
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if products == nil {
		return nil, errMerchant
	}
	rows := make([]Object, len(products))
	for i, p := range products {
		rows[i] = clone(p)
	}
	if e = ucpSnapshot(rows); e != nil {
		return nil, e
	}
	page := obj(b["pagination"])
	offset, _ := strconv.ParseInt(strings.TrimPrefix(str(page["cursor"]), "p"), 10, 64)
	limit, ok := numeric(page["limit"])
	if !ok {
		limit = 10
	}
	limit = min(limit, 50)
	ids := map[string]bool{}
	for _, k := range asStrings(b["ids"]) {
		ids[k] = true
	}
	out := []Object{}
	count, remaining := int64(0), ucpMaxProduct
	currency := str(obj(b["context"])["currency"])
	filterCurrency := price != nil && currency != ""
	supportedCurrency := false
	for _, p := range rows {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		vs := list(p["variants"])
		if filterCurrency && currency != obj(vs[0])["currency"] {
			continue
		}
		supportedCurrency = true
		if categories := asStrings(f["categories"]); len(categories) > 0 && !slices.ContainsFunc(asStrings(p["categories"]), func(k string) bool { return slices.Contains(categories, k) }) {
			continue
		}
		variants := []Object{}
		for _, v := range vs {
			amount, _ := numeric(obj(v)["amount"])
			if amount >= low && amount <= high {
				variants = append(variants, obj(v))
			}
		}
		if len(variants) == 0 {
			continue
		}
		if op.name == "get_product" {
			if p["id"] == b["id"] || slices.ContainsFunc(variants, func(v Object) bool { return v["id"] == b["id"] }) {
				return ucpDetail(p, variants, b)
			}
			continue
		}
		var inputs map[string]bool
		if lookup {
			inputs = ids
			selected := []Object{}
			for i, v := range variants {
				if ids[str(v["id"])] || i == 0 && ids[str(p["id"])] {
					selected = append(selected, v)
				}
			}
			if len(selected) == 0 {
				continue
			}
			variants = selected
		} else {
			count++
			if count <= offset || remaining <= 0 || len(out) >= int(limit) {
				continue
			}
			variants = variants[:1]
		}
		item, n, e := ucpProject(p, variants, nil, inputs)
		if e != nil {
			return nil, e
		}
		remaining -= n
		if len(out) > 0 {
			remaining--
		}
		if remaining >= 0 {
			out = append(out, item)
		} else if lookup {
			return nil, &UCPError{400, "request_too_large", "Request fewer catalog identifiers."}
		}
	}
	if filterCurrency && len(rows) > 0 && !supportedCurrency {
		return nil, invalid("Price filters require the catalog currency.")
	}
	if op.name == "get_product" {
		return nil, &UCPError{200, "not_found", "Product not found."}
	}
	if lookup {
		return Object{"products": out}, nil
	}
	end := offset + int64(len(out))
	pagination := Object{"total_count": count, "has_next_page": end < count}
	if end < count {
		pagination["cursor"] = "p" + strconv.FormatInt(end, 10)
	}
	return Object{"products": out, "pagination": pagination}, nil
}

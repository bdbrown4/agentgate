package doctor

import (
	"bytes"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/net/html"
)

var checkoutHint = regexp.MustCompile(`\b(?:before (?:you )?check ?out|check ?out (?:requires?|requirements|prerequisites)|to check out|before (?:you )?(?:place|placing) (?:an |your )?order)\b.{0,240}\b(?:cart|account|sign in|log in|stock|e-?mail|address|payment|pickup|delivery|shipping|confirm|review|minimum)\b`)

type link struct{ rel, href, source, media string }
type document struct {
	links                      []link
	products                   []object
	text                       string
	invalid                    bool
	forms, complete, automatic int
}

var currency = regexp.MustCompile(`^[A-Z]{3}$`)
var hiddenStyle = regexp.MustCompile(`(?i)(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b`)

// Commas in URI references and quoted titles are part of the field value.
func splitLink(value string, separator byte) []string {
	var fields []string
	start := 0
	var close byte
	for i := 0; i < len(value); i++ {
		switch {
		case close == '"' && value[i] == '\\':
			i++
		case close != 0:
			if value[i] == close {
				close = 0
			}
		case value[i] == '<':
			close = '>'
		case value[i] == '"':
			close = '"'
		case value[i] == separator:
			fields = append(fields, strings.TrimSpace(value[start:i]))
			start = i + 1
		}
	}
	if close == 0 {
		fields = append(fields, strings.TrimSpace(value[start:]))
	}
	return fields
}

func linkMedia(raw string) string {
	media, _, _ := strings.Cut(raw, ";")
	return strings.ToLower(strings.TrimSpace(media))
}

func headerLinks(h http.Header) []link {
	var links []link
	for _, value := range h.Values("Link") {
		for _, field := range splitLink(value, ',') {
			params := splitLink(field, ';')
			if len(params) == 0 || len(params[0]) < 3 || params[0][0] != '<' || !strings.HasSuffix(params[0], ">") {
				continue
			}
			target := params[0][1 : len(params[0])-1]
			values := map[string]string{}
			for _, param := range params[1:] {
				key, v, ok := strings.Cut(param, "=")
				key = strings.ToLower(strings.TrimSpace(key))
				if _, seen := values[key]; ok && !seen {
					values[key] = strings.Trim(strings.TrimSpace(v), "\"")
				}
			}
			for _, rel := range strings.Fields(strings.ToLower(values["rel"])) {
				links = append(links, link{rel, target, "http-header", linkMedia(values["type"])})
			}
		}
	}
	return links
}

func (d *document) productsFrom(v any) {
	switch x := v.(type) {
	case object:
		if isType(x["@type"], "Product") || isType(x["@type"], "MenuItem") {
			d.products = append(d.products, x)
		}
		for _, child := range x {
			d.productsFrom(child)
		}
	case []any:
		for _, child := range x {
			d.productsFrom(child)
		}
	}
}

func parse(p page) *document {
	d := &document{links: headerLinks(p.headers)}
	z := html.NewTokenizer(bytes.NewReader(p.body))
	var text strings.Builder
	names := map[string]bool{}
	field := false
	skip := 0
	ld, form, valid, submit := false, false, false, false
	var hiddenTag string
	for {
		kind := z.Next()
		switch kind {
		case html.ErrorToken:
			d.text = text.String()
			return d
		case html.StartTagToken, html.SelfClosingTagToken:
			t := z.Token()
			a := map[string]string{}
			for _, attr := range t.Attr {
				a[attr.Key] = attr.Val
			}
			if skip > 0 {
				if t.Data == hiddenTag && kind != html.SelfClosingTagToken {
					skip++
				}
				continue
			}
			_, hidden := a["hidden"]
			_, inert := a["inert"]
			if slices.Contains([]string{"script", "style", "template", "title", "noscript"}, t.Data) ||
				hidden || inert || strings.EqualFold(a["aria-hidden"], "true") || hiddenStyle.MatchString(a["style"]) {
				if kind != html.SelfClosingTagToken && !slices.Contains([]string{"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}, t.Data) {
					hiddenTag, skip = t.Data, 1
					ld = t.Data == "script" && strings.EqualFold(a["type"], "application/ld+json")
				}
				continue
			}
			if (t.Data == "link" || t.Data == "a") && a["href"] != "" {
				source := "head-metadata"
				if t.Data == "a" {
					source = "body-link"
				}
				rel := strings.Fields(strings.ToLower(a["rel"]))
				if len(rel) == 0 {
					rel = []string{""}
				}
				for _, r := range rel {
					d.links = append(d.links, link{r, a["href"], source, linkMedia(a["type"])})
				}
			}
			if t.Data == "form" {
				_, form = a["toolname"]
				if form {
					d.forms++
					valid = nonblank(a["toolname"]) && !names[a["toolname"]] && nonblank(a["tooldescription"])
					names[a["toolname"]] = true
					field = false
					submit = false
					if _, ok := a["toolautosubmit"]; ok {
						d.automatic++
					}
				}
			}
			if _, disabled := a["disabled"]; form && !disabled && slices.Contains([]string{"button", "input", "select", "textarea"}, t.Data) {
				if t.Data == "button" && (a["type"] == "" || a["type"] == "submit") || t.Data == "input" && a["type"] == "submit" {
					submit = true
				} else if t.Data != "button" && !slices.Contains([]string{"hidden", "image", "reset", "button"}, a["type"]) {
					field = true
					valid = valid && nonblank(a["name"]) && nonblank(a["toolparamdescription"])
				}
			}
		case html.EndTagToken:
			tag := z.Token().Data
			if skip > 0 {
				if hiddenTag == tag {
					skip--
					ld = false
				}
				continue
			}
			if tag == "form" && form && skip == 0 {
				if valid && field && submit {
					d.complete++
				}
				form = false
			}
		case html.TextToken:
			if ld {
				v, e := decode(z.Text(), false)
				if e != nil {
					d.invalid = true
				} else {
					d.productsFrom(v)
				}
			} else if skip == 0 {
				text.Write(z.Text())
				text.WriteString(" ")
			}
		}
	}
}

func (d *document) find(rel, ending, media string) link {
	for _, source := range []string{"body-link", "head-metadata", "http-header"} {
		for _, l := range d.links {
			if l.source != source || (media != "" && l.media != media) {
				continue
			}
			path, _, _ := strings.Cut(l.href, "?")
			path, _, _ = strings.Cut(path, "#")
			path = strings.TrimRight(path, "/")
			if rel != "" && l.rel == rel || ending != "" && strings.HasSuffix(path, ending) ||
				ending == "/.well-known/agent-card.json" && strings.HasSuffix(path, "/.well-known/agent.json") {
				return l
			}
		}
	}
	return link{}
}

var priceNumber = regexp.MustCompile(`^[0-9]+(\.[0-9]+)?$`)
var availability = []string{"InStock", "OutOfStock", "BackOrder", "Discontinued", "InStoreOnly", "LimitedAvailability", "OnlineOnly", "PreOrder", "PreSale", "SoldOut", "Reserved"}

func term(v any) string {
	return strings.TrimPrefix(strings.TrimPrefix(str(v), "https://schema.org/"), "http://schema.org/")
}
func isType(v any, k string) bool {
	return slices.ContainsFunc(schemaTypes(v), func(x any) bool { return term(x) == k })
}
func priced(product object) bool {
	offers := arr(product["offers"])
	if offers == nil {
		offers = []any{product["offers"]}
	}
	for _, item := range offers {
		o := obj(item)
		price, valid := o["price"].(float64)
		if !valid {
			if !priceNumber.MatchString(str(o["price"])) {
				return false
			}
			p, e := strconv.ParseFloat(str(o["price"]), 64)
			if e != nil {
				return false
			}
			price = p
		}
		if !isType(o["@type"], "Offer") || price < 0 || math.IsInf(price, 0) || !currency.MatchString(str(o["priceCurrency"])) || !slices.Contains(availability, term(o["availability"])) {
			return false
		}
	}
	return len(offers) > 0
}
func (d *document) storefront(r *Report, md string, broken bool) {
	body := strings.ToLower(d.text)
	md = strings.ToLower(md)
	cat := result(len(d.products) > 0, "warn")
	offers, inText, inMD := "skip", "skip", "skip"
	if len(d.products) > 0 {
		offers = "pass"
	}
	sampled := map[string]bool{}
	for _, p := range d.products {
		if !priced(p) {
			offers = "warn"
		}
		if !nonblank(p["name"]) {
			cat = "warn"
			continue
		}
		if len(sampled) >= 25 {
			continue
		}
		name := strings.ToLower(str(p["name"]))
		if len(sampled) == 0 {
			inText, inMD = "pass", "pass"
		}
		sampled[name] = true
		if !strings.Contains(body, name) {
			inText = "warn"
		}
		if !strings.Contains(md, name) {
			inMD = "warn"
		}
	}
	if d.invalid {
		cat = "fail"
	}
	r.add("storefront.catalog", cat, "")
	r.add("storefront.offers", offers, "")
	r.add("storefront.text", inText, "")
	if broken {
		inMD = "fail"
	}
	r.add("storefront.markdown", inMD, "")
	ready := checkoutHint.MatchString(strings.Join(strings.Fields(body), " "))
	r.add("storefront.checkout", result(ready, "warn"), "")
	r.add("storefront.webmcp", result(d.forms > 0 && d.complete == d.forms && d.automatic == 0, "warn"), "")
}

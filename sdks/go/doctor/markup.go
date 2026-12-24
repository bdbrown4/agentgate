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

type link struct{ rel, href, source, media string }
type document struct {
	links                      []link
	products                   []object
	text                       string
	invalid                    bool
	forms, complete, automatic int
}

var linkTarget = regexp.MustCompile(`<([^>]+)>`)
var linkRel = regexp.MustCompile(`(?i)\brel\s*=\s*"?([\w-]+)`)
var currency = regexp.MustCompile(`^[A-Z]{3}$`)

func headerLinks(h http.Header) []link {
	var links []link
	for _, value := range h.Values("Link") {
		for _, field := range strings.Split(value, ",") {
			href, rel := linkTarget.FindStringSubmatch(field), linkRel.FindStringSubmatch(field)
			if len(href) > 1 && len(rel) > 1 {
				links = append(links, link{strings.ToLower(rel[1]), href[1], "http-header", ""})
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
	hidden := func(tag string) bool {
		return slices.Contains([]string{"script", "style", "template", "title", "noscript"}, tag)
	}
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
			if hidden(t.Data) && kind != html.SelfClosingTagToken {
				ld = t.Data == "script" && strings.EqualFold(a["type"], "application/ld+json") && skip == 0
				skip++
			}
			if skip > 0 {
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
					d.links = append(d.links, link{r, a["href"], source, a["type"]})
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
			if hidden(tag) {
				skip = max(0, skip-1)
				ld = false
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
	for _, l := range d.links {
		if rel != "" && l.rel == rel && (media == "" || l.media == media) {
			return l
		}
	}
	for _, l := range d.links {
		if ending != "" && strings.HasSuffix(l.href, ending) && (media == "" || l.media == media) {
			return l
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
	ready := slices.ContainsFunc([]string{"before checkout", "to check out", "before you pay", "before you check out"}, func(s string) bool { return strings.Contains(body, s) })
	r.add("storefront.checkout", result(ready, "warn"), "")
	r.add("storefront.webmcp", result(d.forms > 0 && d.complete == d.forms && d.automatic == 0, "warn"), "")
}

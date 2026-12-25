package gateway

import (
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

const schemaOrigin = "https://schema.org"

type CatalogBusiness struct {
	Name        string `json:"name"`
	URL         string `json:"url"`
	Currency    string `json:"currency"`
	Type        string `json:"type,omitempty"`
	ID          string `json:"id,omitempty"`
	Description string `json:"description,omitempty"`
	Logo        string `json:"logo,omitempty"`
	City        string `json:"city,omitempty"`
}
type CatalogPickup struct {
	Method         string `json:"method"`
	Date           string `json:"date"`
	Time           string `json:"time"`
	TimeZone       string `json:"timeZone"`
	PublicLocation string `json:"publicLocation,omitempty"`
}
type CatalogProperty struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}
type CatalogProduct struct {
	Name               string            `json:"name"`
	URL                string            `json:"url"`
	SKU                string            `json:"sku"`
	Price              string            `json:"price"`
	Inventory          int64             `json:"inventory"`
	HideInventoryLevel bool              `json:"hideInventoryLevel,omitempty"`
	Image              string            `json:"image,omitempty"`
	Description        string            `json:"description,omitempty"`
	Properties         []CatalogProperty `json:"properties,omitempty"`
	// nil leaves availability unrestricted. An empty slice means no pickup can be promised.
	Pickups []CatalogPickup `json:"pickups"`
}

var errPublic = errors.New("invalid public catalog fields")
var currencyCode = regexp.MustCompile(`^[A-Z]{3}$`)
var pricePattern = regexp.MustCompile(`^[0-9]+(?:\.[0-9]+)?$`)

func labeled(fields ...string) bool {
	for _, f := range fields {
		if strings.TrimSpace(f) == "" {
			return false
		}
	}
	return true
}
func catalogURL(raw, base string) (string, error) {
	if !labeled(raw) || strings.ContainsAny(raw, "\\\n\t\r") {
		return "", errPublic
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return "", errPublic
	}
	if base != "" {
		b, e := url.Parse(base)
		if e != nil {
			return "", errPublic
		}
		u = b.ResolveReference(u)
	}
	if (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil || u.Port() == "0" {
		return "", errPublic
	}
	u.Host = strings.ToLower(u.Host)
	if u.Scheme == "http" && u.Port() == "80" || u.Scheme == "https" && u.Port() == "443" {
		u.Host = strings.TrimSuffix(u.Host, ":"+u.Port())
	}
	if u.Path == "" {
		u.Path = "/"
	}
	u.RawQuery = strings.ReplaceAll(u.RawQuery, " ", "%20")
	return u.String(), nil
}
func seller(b CatalogBusiness) (Object, error) {
	if !currencyCode.MatchString(b.Currency) || !labeled(b.Name) {
		return nil, errPublic
	}
	base, err := catalogURL(b.URL, "")
	if err != nil {
		return nil, err
	}
	if b.ID == "" {
		b.ID = "#business"
	}
	if b.Type == "" {
		b.Type = "LocalBusiness"
	}
	id, err := catalogURL(b.ID, base)
	if err != nil || !labeled(b.Type) {
		return nil, errPublic
	}
	return Object{"@id": id, "@type": b.Type, "name": b.Name}, nil
}
func catalogItem(b CatalogBusiness, item CatalogProduct, vendor Object) (Object, error) {
	if item.Inventory < 0 || item.Inventory > 9007199254740991 || !pricePattern.MatchString(item.Price) || !labeled(item.Name, item.SKU) {
		return nil, errPublic
	}
	link, err := catalogURL(item.URL, b.URL)
	if err != nil {
		return nil, err
	}
	id, err := catalogURL("#product", link)
	if err != nil {
		return nil, err
	}
	var props []Object
	add := func(k, v string) { props = append(props, Object{"@type": "PropertyValue", "name": k, "value": v}) }
	for _, p := range item.Properties {
		if !labeled(p.Name, p.Value) {
			return nil, errPublic
		}
		add(p.Name, p.Value)
	}
	offers := Object{"@type": "Offer", "url": link, "priceCurrency": b.Currency, "price": item.Price, "seller": vendor}
	if !item.HideInventoryLevel {
		offers["inventoryLevel"] = Object{"@type": "QuantitativeValue", "value": item.Inventory}
	}
	if item.Inventory == 0 {
		offers["availability"] = schemaOrigin + "/OutOfStock"
	} else {
		if item.Pickups == nil || len(item.Pickups) > 0 {
			offers["availability"] = schemaOrigin + "/InStock"
		}
		if len(item.Pickups) > 0 {
			offers["availableDeliveryMethod"] = schemaOrigin + "/OnSitePickup"
		}
		for _, slot := range item.Pickups {
			if !labeled(slot.Method, slot.TimeZone, slot.Date, slot.Time) {
				return nil, errPublic
			}
			values := []string{slot.Date, slot.Time}
			if slot.PublicLocation != "" {
				if !labeled(slot.PublicLocation) {
					return nil, errPublic
				}
				values = append(values, slot.PublicLocation)
			}
			add(slot.Method+" pickup ("+slot.TimeZone+")", strings.Join(values, " · "))
		}
	}
	out := Object{"@id": id, "name": item.Name, "sku": item.SKU, "url": link, "offers": offers}
	if item.Description != "" {
		if !labeled(item.Description) {
			return nil, errPublic
		}
		out["description"] = item.Description
	}
	if item.Image != "" {
		out["image"], err = catalogURL(item.Image, link)
		if err != nil {
			return nil, err
		}
	}
	if len(props) > 0 {
		out["additionalProperty"] = props
	}
	return out, nil
}

// CatalogProductJSONLD embeds the public seller on a product detail page.
func CatalogProductJSONLD(b CatalogBusiness, item CatalogProduct) (Object, error) {
	vendor, err := seller(b)
	if err != nil {
		return nil, err
	}
	out, err := catalogItem(b, item, vendor)
	if err != nil {
		return nil, err
	}
	out["@context"] = schemaOrigin
	out["@type"] = "Product"
	return out, nil
}

// CatalogMenuJSONLD distinguishes a nil catalog from a known empty menu.
func CatalogMenuJSONLD(b CatalogBusiness, items []CatalogProduct, menuName string) (Object, error) {
	out, err := seller(b)
	if err != nil {
		return nil, err
	}
	out["@context"] = schemaOrigin
	out["url"], err = catalogURL(b.URL, "")
	if err != nil {
		return nil, err
	}
	out["currenciesAccepted"] = b.Currency
	if b.Description != "" {
		if !labeled(b.Description) {
			return nil, errPublic
		}
		out["description"] = b.Description
	}
	if b.Logo != "" {
		out["logo"], err = catalogURL(b.Logo, b.URL)
		if err != nil {
			return nil, err
		}
	}
	if b.City != "" {
		if !labeled(b.City) {
			return nil, errPublic
		}
		out["areaServed"] = Object{"@type": "City", "name": b.City}
	}
	if items != nil {
		if menuName == "" {
			menuName = "Menu"
		}
		if !labeled(menuName) {
			return nil, errPublic
		}
		rows := make([]Object, 0, len(items))
		for _, item := range items {
			row, err := catalogItem(b, item, Object{"@id": out["@id"]})
			if err != nil {
				return nil, err
			}
			row["@type"] = []string{"MenuItem", "Product"}
			rows = append(rows, row)
		}
		id, err := catalogURL("#menu", b.URL)
		if err != nil {
			return nil, err
		}
		out["hasMenu"] = Object{"@type": "Menu", "@id": id, "name": menuName, "hasMenuItem": rows}
	}
	return out, nil
}

// SerializeJSONLD escapes the HTML closing delimiter for script element text.
func SerializeJSONLD(data Object) (string, error) {
	raw, err := StableStringify(data)
	return strings.ReplaceAll(raw, "<", `\u003c`), err
}

var formName = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,128}$`)

type WebMCPForm struct {
	Form   map[string]string
	active bool
}

// NewWebMCPForm leaves unavailable or duplicate forms unregistered.
func NewWebMCPForm(name, description string, enabled bool, reserved ...string) WebMCPForm {
	active := enabled && formName.MatchString(name) && labeled(description) && !slices.Contains(reserved, name)
	attrs := map[string]string{}
	if active {
		attrs["toolname"] = name
		attrs["tooldescription"] = description
	}
	return WebMCPForm{attrs, active}
}
func (f WebMCPForm) Field(name, description, title string) map[string]string {
	out := map[string]string{"name": name}
	if f.active && labeled(name, description) {
		out["toolparamdescription"] = description
		if labeled(title) {
			out["toolparamtitle"] = title
		}
	}
	return out
}

func ContentSignal(signals map[string]string) (string, error) {
	var values []string
	for _, k := range []string{"search", "ai-input", "ai-train"} {
		if v, ok := signals[k]; ok {
			if v != "yes" && v != "no" {
				return "", errors.New("expected yes or no for " + k)
			}
			values = append(values, k+"="+v)
		}
	}
	return strings.Join(values, ", "), nil
}

// ContentSignalHeaders returns a copy and preserves a host policy, even an empty one.
func ContentSignalHeaders(signals map[string]string, existing http.Header) (http.Header, error) {
	h := existing.Clone()
	if h == nil {
		h = make(http.Header)
	}
	for k := range h {
		if strings.EqualFold(k, "content-signal") {
			return h, nil
		}
	}
	signal, err := ContentSignal(signals)
	if err != nil {
		return nil, err
	}
	if signal != "" {
		h.Set("Content-Signal", signal)
	}
	return h, nil
}

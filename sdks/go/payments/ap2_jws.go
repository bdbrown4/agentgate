package payments

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"

	"github.com/bdbrown4/agentgate/sdks/go/internal/jsonwire"
	jose "github.com/go-jose/go-jose/v4"
)

// Signed JWS and SD-JWT presentation handling for the supported AP2 profile.
// Signature operations always use go-jose and locally configured keys.
var invalidProof = &AP2Error{"invalid_credential", "invalid mandate evidence"}

func ap2Hash(s string) string {
	v := sha256.Sum256([]byte(s))
	return base64.RawURLEncoding.EncodeToString(v[:])
}
func ap2Decode(s string) ([]byte, error) {
	if s == "" || strings.ContainsAny(s, "\r\n") {
		return nil, invalidProof
	}
	return base64.RawURLEncoding.Strict().DecodeString(s)
}
func ap2Alg(k object, action string) string {
	var alg string
	switch {
	case k["kty"] == "EC" && k["crv"] == "P-256":
		alg = "ES256"
	case k["kty"] == "OKP" && k["crv"] == "Ed25519":
		alg = "EdDSA"
	case k["kty"] == "RSA":
		alg = "RS256"
	default:
		return ""
	}
	if v, has := k["use"]; has && v != "sig" {
		return ""
	}
	if v, has := k["alg"]; has && v != alg {
		return ""
	}
	if v, has := k["key_ops"]; has {
		var ops []string
		if decode(v, &ops) != nil || !slices.Contains(ops, action) {
			return ""
		}
	}
	return alg
}
func ap2Key(v object, alg string) (*jose.JSONWebKey, error) {
	data, e := json.Marshal(v)
	if e != nil {
		return nil, invalidProof
	}
	var key jose.JSONWebKey
	if json.Unmarshal(data, &key) != nil || !key.Valid() || alg == "" {
		return nil, invalidProof
	}
	return &key, nil
}
func ap2Sign(claims, key object) (string, error) {
	alg := ap2Alg(key, "sign")
	jwk, e := ap2Key(key, alg)
	if e != nil {
		return "", invalidProof
	}
	headers := new(jose.SignerOptions).WithType("JWT")
	if kid := asString(key["kid"]); kid != "" {
		headers.WithHeader("kid", kid)
	}
	signer, e := jose.NewSigner(jose.SigningKey{Algorithm: jose.SignatureAlgorithm(alg), Key: jwk.Key}, headers)
	if e != nil {
		return "", invalidProof
	}
	payload, e := json.Marshal(claims)
	if e != nil {
		return "", e
	}
	signed, e := signer.Sign(payload)
	if e != nil {
		return "", invalidProof
	}
	return signed.CompactSerialize()
}
func (a *AP2Verifier) checkedJWS(compact string, keys []object, expiry, binding bool) (object, error) {
	if len(compact) > 1<<20 || strings.Count(compact, ".") != 2 {
		return nil, invalidProof
	}
	parts := strings.Split(compact, ".")
	h, e := ap2Decode(parts[0])
	if e != nil {
		return nil, invalidProof
	}
	header, e := jsonwire.StrictObject(h)
	if e != nil {
		return nil, invalidProof
	}
	if _, has := header["crit"]; has {
		return nil, invalidProof
	}
	if b, has := header["b64"]; has && b != true {
		return nil, invalidProof
	}
	if binding && header["typ"] != "kb+jwt" {
		return nil, invalidProof
	}
	kid := asString(header["kid"])
	if _, has := header["kid"]; has && kid == "" {
		return nil, invalidProof
	}
	alg := asString(header["alg"])
	if alg == "" {
		return nil, invalidProof
	}
	if _, e = ap2Decode(parts[1]); e != nil {
		return nil, invalidProof
	}
	if _, e = ap2Decode(parts[2]); e != nil {
		return nil, invalidProof
	}
	jws, e := jose.ParseSignedCompact(compact, []jose.SignatureAlgorithm{jose.SignatureAlgorithm(alg)})
	if e != nil {
		return nil, invalidProof
	}
	for _, k := range keys {
		if ap2Alg(k, "verify") != alg || kid != "" && asString(k["kid"]) != "" && kid != asString(k["kid"]) {
			continue
		}
		key, e := ap2Key(k, alg)
		if e != nil {
			continue
		}
		raw, e := jws.Verify(key.Public().Key)
		if e != nil {
			continue
		}
		claims, e := jsonwire.StrictObject(raw)
		if e != nil {
			return nil, invalidProof
		}
		if err := a.checkTimes(claims, expiry); err != nil {
			return nil, err
		}
		return claims, nil
	}
	return nil, invalidProof
}

func (a *AP2Verifier) checkTimes(claims object, expiry bool) error {
	if expiry && claims["exp"] == nil {
		return invalidProof
	}
	now := float64(instant(a.Now).Unix())
	for _, name := range []string{"exp", "nbf", "iat"} {
		if n, has := claims[name]; has {
			t, ok := n.(float64)
			if !ok {
				return invalidProof
			}
			if name == "exp" && t+a.skew < now {
				return &AP2Error{"expired", "the mandate has expired"}
			}
			if name != "exp" && t > now+a.skew {
				return invalidProof
			}
		}
	}
	return nil
}

// Only omissions of array elements in these two allowlists can safely
// narrow a mandate. Object properties and whole constraints never qualify.
type disclosurePath uint8

const (
	otherField disclosurePath = iota
	mandateRoot
	constraintsArray
	constraintEntry
	itemsArray
	itemEntry
	alternativesArray
)

func (path disclosurePath) field(name string) disclosurePath {
	switch {
	case path == mandateRoot && name == "constraints":
		return constraintsArray
	case path == constraintEntry && name == "allowed":
		return alternativesArray
	case path == constraintEntry && name == "items":
		return itemsArray
	case path == itemEntry && name == "acceptable_items":
		return alternativesArray
	default:
		return otherField
	}
}

func (path disclosurePath) element() disclosurePath {
	switch path {
	case constraintsArray:
		return constraintEntry
	case itemsArray:
		return itemEntry
	default:
		return otherField
	}
}

type sdExpander struct {
	parts                  map[string][]any
	seen                   map[string]bool
	missing, unsafeMissing bool
}

func (d *sdExpander) take(k any, n int) ([]any, error) {
	s := asString(k)
	if len(s) != 43 || d.seen[s] {
		return nil, invalidProof
	}
	if _, e := ap2Decode(s); e != nil {
		return nil, invalidProof
	}
	d.seen[s] = true
	v, ok := d.parts[s]
	if !ok {
		d.missing = true
		return nil, nil
	}
	if len(v) != n {
		return nil, invalidProof
	}
	delete(d.parts, s)
	return v, nil
}
func (d *sdExpander) expand(v any, depth int, path disclosurePath) (any, error) {
	if depth > 48 {
		return nil, invalidProof
	}
	switch raw := v.(type) {
	case []any:
		out := make([]any, 0, len(raw))
		for _, x := range raw {
			if digest, has := asObject(x)["..."]; has {
				if len(asObject(x)) != 1 {
					return nil, invalidProof
				}
				p, e := d.take(digest, 2)
				if e != nil {
					return nil, e
				}
				if p == nil {
					if path != alternativesArray {
						d.unsafeMissing = true
					}
					continue
				}
				x = p[1]
			}
			item, e := d.expand(x, depth+1, path.element())
			if e != nil {
				return nil, e
			}
			out = append(out, item)
		}
		return out, nil
	case object:
		out := object{}
		for k, x := range raw {
			if k == "..." || k == "_sd_alg" && depth != 0 {
				return nil, invalidProof
			}
			if k == "_sd" || k == "_sd_alg" {
				continue
			}
			z, e := d.expand(x, depth+1, path.field(k))
			if e != nil {
				return nil, e
			}
			out[k] = z
		}
		if values, has := raw["_sd"]; has {
			slots, ok := values.([]any)
			if !ok {
				return nil, invalidProof
			}
			for _, digest := range slots {
				t, e := d.take(digest, 3)
				if e != nil {
					return nil, e
				}
				if t == nil {
					d.unsafeMissing = true
					continue
				}
				key, ok := t[1].(string)
				_, duplicate := out[key]
				if !ok || duplicate || key == "..." || key == "_sd" || key == "_sd_alg" || key == "__proto__" {
					return nil, invalidProof
				}
				out[key], e = d.expand(t[2], depth+1, path.field(key))
				if e != nil {
					return nil, e
				}
			}
		}
		return out, nil
	default:
		return v, nil
	}
}

type ap2Data struct {
	claims                      object
	missing, unsafeMissing      bool
	binding, hash, issuerDigest string
}

func (a *AP2Verifier) presentation(text string, keys []object) (*ap2Data, error) {
	if len(text) > 1<<20 || strings.Count(text, "~") > 257 {
		return nil, invalidProof
	}
	parts := strings.Split(text, "~")
	if len(parts) < 2 {
		return nil, invalidProof
	}
	claims, e := a.checkedJWS(parts[0], keys, true, false)
	if e != nil {
		return nil, e
	}
	if alg, exists := claims["_sd_alg"]; exists && alg != AP2HashAlg {
		return nil, invalidProof
	}
	d := sdExpander{parts: map[string][]any{}, seen: map[string]bool{}}
	for _, encoded := range parts[1 : len(parts)-1] {
		hash := ap2Hash(encoded)
		raw, e := ap2Decode(encoded)
		if e != nil || d.parts[hash] != nil {
			return nil, invalidProof
		}
		obj, e := jsonwire.StrictObject(append(append([]byte("{\"d\":"), raw...), '}'))
		if e != nil || len(obj) != 1 {
			return nil, invalidProof
		}
		entry, ok := obj["d"].([]any)
		if !ok || len(entry) != 2 && len(entry) != 3 {
			return nil, invalidProof
		}
		if _, ok := entry[0].(string); !ok {
			return nil, invalidProof
		}
		d.parts[hash] = entry
	}
	expanded, e := d.expand(claims, 0, mandateRoot)
	if e != nil || len(d.parts) != 0 {
		return nil, invalidProof
	}
	binding := parts[len(parts)-1]
	if binding != "" && strings.Count(binding, ".") != 2 {
		return nil, invalidProof
	}
	full := asObject(expanded)
	if err := a.checkTimes(full, true); err != nil {
		return nil, err
	}
	return &ap2Data{claims: full, missing: d.missing, unsafeMissing: d.unsafeMissing, binding: binding, hash: ap2Hash(strings.TrimSuffix(text, binding)), issuerDigest: ap2Hash(parts[0])}, nil
}

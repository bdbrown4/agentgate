//! The AP2 profile accepts asymmetric signatures only. No header can trigger
//! a remote key lookup. RustCrypto is selected on these operations only.
use super::*;
use crate::{doctor::decode_object, gateway::auth::verify_signature};
use base64::prelude::*;
use jsonwebtoken::{Algorithm, EncodingKey};
use serde_json::Map;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub(super) fn digest(s: &str) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(s.as_bytes()))
}

pub(super) fn sign(receipt: &Ap2ReceiptKey, payload: &Value) -> StoreResult<String> {
    let alg = &receipt.algorithm;
    let key = match alg.as_str() {
        "ES256" => EncodingKey::from_ec_der(&receipt.der),
        "EdDSA" => EncodingKey::from_ed_der(&receipt.der),
        "RS256" => EncodingKey::from_rsa_der(&receipt.der),
        _ => return Err(invalid("unsupported receipt signature")),
    };
    let mut header = json!({"alg":alg,"typ":"JWT"});
    if let Some(kid) = &receipt.kid {
        header["kid"] = json!(kid)
    }
    let unsigned = format!(
        "{}.{}",
        BASE64_URL_SAFE_NO_PAD.encode(header.to_string()),
        BASE64_URL_SAFE_NO_PAD.encode(payload.to_string())
    );
    let alg: Algorithm = alg.parse()?;
    let signer = (jsonwebtoken::crypto::rust_crypto::DEFAULT_PROVIDER.signer_factory)(&alg, &key)
        .map_err(|_| invalid("receipt signing unavailable"))?;
    let signature = signer
        .try_sign(unsigned.as_bytes())
        .map_err(|_| invalid("receipt signing unavailable"))?;
    Ok(format!(
        "{unsigned}.{}",
        BASE64_URL_SAFE_NO_PAD.encode(signature)
    ))
}

fn permitted(key: &Value) -> Option<&'static str> {
    let alg = match (key["kty"].as_str()?, key["crv"].as_str()) {
        ("EC", Some("P-256")) => "ES256",
        ("OKP", Some("Ed25519")) => "EdDSA",
        ("RSA", _) => "RS256",
        _ => return None,
    };
    if key.get("alg").is_some_and(|a| a != alg) || key.get("use").is_some_and(|u| u != "sig") {
        return None;
    }
    if let Some(ops) = key.get("key_ops")
        && !ops.as_array()?.iter().any(|v| v == "verify")
    {
        return None;
    }
    Some(alg)
}

fn decode(s: &str) -> StoreResult<Vec<u8>> {
    if s.is_empty() {
        return Err(invalid("missing segment"));
    }
    BASE64_URL_SAFE_NO_PAD
        .decode(s)
        .map_err(|_| invalid("invalid base64url"))
}
fn doc(s: &str) -> StoreResult<Value> {
    decode_object(&decode(s)?).ok_or_else(|| invalid("invalid signed object"))
}

#[derive(Clone, Copy, PartialEq)]
enum Location {
    Root,
    Constraints,
    Constraint,
    Items,
    Item,
    Alternatives,
    Other,
}
impl Location {
    fn property(self, name: &str) -> Self {
        match (self, name) {
            (Self::Root, "constraints") => Self::Constraints,
            (Self::Constraint, "items") => Self::Items,
            (Self::Constraint, "allowed") | (Self::Item, "acceptable_items") => Self::Alternatives,
            _ => Self::Other,
        }
    }
    fn element(self) -> Self {
        match self {
            Self::Constraints => Self::Constraint,
            Self::Items => Self::Item,
            _ => Self::Other,
        }
    }
}

struct Disclosures {
    parts: HashMap<String, Vec<Value>>,
    seen: HashSet<String>,
    missing: bool,
    missing_constraint: bool,
}
impl Disclosures {
    fn take(&mut self, slot: &Value, size: usize) -> StoreResult<Option<Vec<Value>>> {
        let hash = slot
            .as_str()
            .ok_or_else(|| invalid("invalid disclosure digest"))?;
        if hash.len() != 43 || decode(hash)?.len() != 32 || !self.seen.insert(hash.to_string()) {
            return Err(invalid("invalid or repeated digest"));
        }
        let tuple = self.parts.remove(hash);
        if tuple.as_ref().is_some_and(|v| v.len() != size) {
            return Err(invalid("invalid disclosure type"));
        }
        self.missing |= tuple.is_none();
        Ok(tuple)
    }
    fn visit(&mut self, value: Value, depth: usize, location: Location) -> StoreResult<Value> {
        if depth > 48 {
            return Err(invalid("excessive nested claims"));
        }
        match value {
            Value::Array(raw) => {
                let mut output = Vec::new();
                for entry in raw {
                    if let Some(slot) = entry.get("...") {
                        if !entry.as_object().is_some_and(|o| o.len() == 1) {
                            return Err(invalid("invalid array slot"));
                        }
                        if let Some(mut parts) = self.take(slot, 2)? {
                            output.push(self.visit(
                                parts.remove(1),
                                depth + 1,
                                location.element(),
                            )?)
                        } else if location != Location::Alternatives {
                            self.missing_constraint = true;
                        }
                    } else {
                        output.push(self.visit(entry, depth + 1, location.element())?)
                    }
                }
                Ok(Value::Array(output))
            }
            Value::Object(mut raw) => {
                if raw.contains_key("...") || depth > 0 && raw.contains_key("_sd_alg") {
                    return Err(invalid("misplaced disclosure marker"));
                }
                raw.remove("_sd_alg");
                let slots = raw.remove("_sd");
                let mut output = Map::new();
                for (k, v) in raw {
                    let child = location.property(&k);
                    output.insert(k, self.visit(v, depth + 1, child)?);
                }
                if let Some(slots) = slots {
                    for slot in slots
                        .as_array()
                        .ok_or_else(|| invalid("invalid disclosure slots"))?
                    {
                        if let Some(mut parts) = self.take(slot, 3)? {
                            let value = parts.remove(2);
                            let key = parts[1]
                                .as_str()
                                .ok_or_else(|| invalid("missing disclosure name"))?;
                            if matches!(key, "_sd" | "_sd_alg" | "..." | "__proto__")
                                || output.contains_key(key)
                            {
                                return Err(invalid("duplicate or reserved disclosure"));
                            }
                            output.insert(
                                key.to_string(),
                                self.visit(value, depth + 1, location.property(key))?,
                            );
                        } else {
                            self.missing_constraint = true;
                        }
                    }
                }
                Ok(Value::Object(output))
            }
            v => Ok(v),
        }
    }
}
struct Presentation<'a> {
    claims: Value,
    hidden: bool,
    hidden_constraint: bool,
    binding: &'a str,
    hash: String,
}
pub(super) struct Evidence {
    pub claims: Value,
    pub mode: &'static str,
    pub hash: String,
    pub limits: Vec<Value>,
    pub open_hashes: Vec<String>,
    pub issuer_hashes: Vec<String>,
}

// Compare every field and array position, accepting equivalent integral
// JSON spellings without treating a numeric string as a number.
fn same_claim(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).is_some_and(|w| same_claim(v, w)))
        }
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(v, w)| same_claim(v, w))
        }
        (Value::Number(_), Value::Number(_)) => {
            a == b || amount(a).is_some_and(|v| amount(b) == Some(v))
        }
        _ => a == b,
    }
}

impl Ap2Verifier {
    pub(super) fn check(
        &self,
        text: &str,
        keys: &[Value],
        expiry: bool,
        binding: bool,
    ) -> StoreResult<Value> {
        if text.len() > 1048576 || text.bytes().filter(|&b| b == b'.').count() != 2 {
            return Err(invalid("invalid signed presentation"));
        }
        let (input, signature) = text
            .rsplit_once('.')
            .ok_or_else(|| invalid("missing signature"))?;
        let (h, p) = input
            .split_once('.')
            .ok_or_else(|| invalid("missing header"))?;
        let header = doc(h)?;
        let alg = field(&header, "alg");
        if header.get("crit").is_some()
            || header.get("b64").is_some_and(|v| v != true)
            || binding && header["typ"] != "kb+jwt"
            || header.get("kid").is_some() && field(&header, "kid").is_empty()
        {
            return Err(invalid("invalid signed header"));
        }
        let sig = decode(signature)?;
        if !keys.iter().any(|k| {
            permitted(k) == Some(alg)
                && (header.get("kid").is_none()
                    || k.get("kid").is_none()
                    || header["kid"] == k["kid"])
                && verify_signature(k, alg, input.as_bytes(), &sig) == Some(true)
        }) {
            return Err(invalid("no trusted key verified this signature"));
        }
        let payload = doc(p)?;
        self.times(&payload, expiry)?;
        Ok(payload)
    }
    fn times(&self, payload: &Value, expiry: bool) -> StoreResult<()> {
        let current = (self.now)().div_euclid(1000) as f64;
        let skew = self.clock_skew_seconds as f64;
        if expiry && payload.get("exp").is_none() {
            return Err(invalid("mandatory expiration missing"));
        }
        for key in ["exp", "iat", "nbf"] {
            if let Some(raw) = payload.get(key) {
                let n = amount(raw).ok_or_else(|| invalid("invalid timestamp"))? as f64;
                if key == "exp" && n + skew < current {
                    return Err(ap2error("expired", "the mandate has expired"));
                }
                if key != "exp" && n > current + skew {
                    return Err(invalid("not yet valid"));
                }
            }
        }
        Ok(())
    }
    fn presentation<'a>(&self, text: &'a str, keys: &[Value]) -> StoreResult<Presentation<'a>> {
        if text.len() > 1048576 || text.bytes().filter(|&b| b == b'~').count() > 257 {
            return Err(invalid("invalid presentation size"));
        }
        let (body, binding) = text
            .rsplit_once('~')
            .ok_or_else(|| invalid("missing presentation delimiter"))?;
        if !binding.is_empty() && binding.matches('.').count() != 2 {
            return Err(invalid("invalid binding"));
        }
        let mut entries = body.split('~');
        let payload = self.check(entries.next().unwrap_or_default(), keys, false, false)?;
        if payload.get("_sd_alg").is_some_and(|v| v != AP2_HASH_ALG) {
            return Err(invalid("unsupported disclosure algorithm"));
        }
        let mut d = Disclosures {
            parts: HashMap::new(),
            seen: HashSet::new(),
            missing: false,
            missing_constraint: false,
        };
        for encoded in entries {
            let mut buf = b"{\"d\":".to_vec();
            buf.extend(decode(encoded)?);
            buf.push(b'}');
            let mut v = decode_object(&buf).ok_or_else(|| invalid("invalid disclosure"))?;
            if !v.as_object().is_some_and(|o| o.len() == 1) {
                return Err(invalid("invalid disclosure tuple"));
            }
            let Value::Array(parts) = v["d"].take() else {
                return Err(invalid("invalid disclosure"));
            };
            if !matches!(parts.len(), 2 | 3)
                || !parts[0].is_string()
                || d.parts.insert(digest(encoded), parts).is_some()
            {
                return Err(invalid("invalid or repeated disclosure"));
            }
        }
        let claims = d.visit(payload, 0, Location::Root)?;
        self.times(&claims, true)?;
        if !d.parts.is_empty() {
            return Err(invalid("unused disclosure"));
        }
        Ok(Presentation {
            claims,
            hidden: d.missing,
            hidden_constraint: d.missing_constraint,
            binding,
            hash: digest(&format!("{body}~")),
        })
    }
    pub(super) fn evidence(
        &self,
        checkout: bool,
        text: &str,
        options: &Value,
    ) -> StoreResult<Evidence> {
        let (keys, open_vct, vct, aud) = if checkout {
            (
                &self.checkout_keys,
                AP2_CHECKOUT_OPEN,
                AP2_CHECKOUT_CLOSED,
                self.merchant_id(),
            )
        } else {
            (
                &self.payment_keys,
                AP2_PAYMENT_OPEN,
                AP2_PAYMENT_CLOSED,
                "credential-provider",
            )
        };
        let mut holder: Option<Value> = None;
        let mut open_hashes = Vec::<String>::new();
        let mut issuer_hashes = vec![];
        let mut fixed = vec![];
        let mut limits = vec![];
        if let Some(values) = options.get("openMandates") {
            for item in values
                .as_array()
                .ok_or_else(|| invalid("invalid mandate list"))?
            {
                let raw = item
                    .as_str()
                    .ok_or_else(|| invalid("invalid open presentation"))?;
                // Each parent authorizes exactly one next signer. Never let
                // earlier wallet keys substitute for the endorsed delegate.
                let trusted = holder
                    .as_ref()
                    .map(std::slice::from_ref)
                    .unwrap_or(keys.as_slice());
                let proof = self.presentation(raw, trusted)?;
                if proof.hidden_constraint
                    || !proof.binding.is_empty()
                    || proof.claims["vct"] != open_vct
                    || proof.claims.get("aud").is_some_and(|v| v != aud)
                    || proof.claims.get("sd_hash").map(Value::as_str)
                        != open_hashes.last().map(|s| Some(s.as_str()))
                {
                    return Err(constraint());
                }
                let key = &proof.claims["cnf"]["jwk"];
                if permitted(key).is_none() {
                    return Err(invalid("missing holder key"));
                }
                holder = Some(key.clone());
                if let Some(c) = proof.claims.get("constraints") {
                    limits.extend(c.as_array().ok_or_else(constraint)?.iter().cloned());
                }
                if !checkout {
                    for field in [
                        "payment_amount",
                        "payee",
                        "payment_instrument",
                        "pisp",
                        "execution_date",
                    ] {
                        if let Some(value) = proof.claims.get(field) {
                            fixed.push((field, value.clone()));
                        }
                    }
                }
                open_hashes.push(proof.hash);
                // Different disclosures of the same issuer-signed grant must
                // contend for the same single-use claim.
                issuer_hashes.push(digest(raw.split('~').next().unwrap_or_default()));
            }
        }
        let trusted = holder
            .as_ref()
            .map(std::slice::from_ref)
            .unwrap_or(keys.as_slice());
        let present = self.presentation(text, trusted)?;
        if present.claims["vct"] != vct
            || present.claims.get("aud").is_some_and(|v| v != aud)
            || present.claims.get("sd_hash").map(Value::as_str)
                != open_hashes.last().map(|s| Some(s.as_str()))
        {
            return Err(ap2error(
                "invalid_mandate",
                "incorrect mandate type, parent or audience",
            ));
        }
        if fixed.iter().any(|(key, value)| {
            present
                .claims
                .get(*key)
                .is_none_or(|v| !same_claim(v, value))
        }) {
            return Err(constraint());
        }
        if present.binding.is_empty() {
            if holder.is_some()
                || present.hidden
                || options.get("nonce").is_some()
                || present.claims.get("cnf").is_some()
                || present.claims.get("aud").is_some()
            {
                return Err(invalid("missing holder proof"));
            }
        } else {
            let holder = holder.as_ref().unwrap_or(&present.claims["cnf"]["jwk"]);
            let check = self.check(present.binding, std::slice::from_ref(holder), true, true)?;
            if check["sd_hash"] != present.hash
                || check.get("iat").is_none()
                || check["aud"] != aud
                || field(&check, "nonce").is_empty()
                || options.get("nonce").is_some_and(|v| v != &check["nonce"])
            {
                return Err(invalid("invalid holder proof"));
            }
        }
        Ok(Evidence {
            claims: present.claims,
            mode: if holder.is_none() {
                "direct"
            } else {
                "delegated"
            },
            hash: present.hash,
            limits,
            open_hashes,
            issuer_hashes,
        })
    }
}

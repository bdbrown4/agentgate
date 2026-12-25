//! AP2 merchant-side checkout and payment mandate verification.
//! All keys are local. Verification never fetches a key or moves money.
use super::{
    ConsentVerifier, MAX_MINOR, Money, MoneyFormat, assert_money, budget::now_ms, engine::field,
};
use crate::state::StoreResult;
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::Arc;
mod claims;
mod constraints;

pub const AP2_HASH_ALG: &str = "sha-256";
pub const AP2_CHECKOUT_CLOSED: &str = "mandate.checkout.1";
pub const AP2_CHECKOUT_OPEN: &str = "mandate.checkout.open.1";
pub const AP2_PAYMENT_CLOSED: &str = "mandate.payment.1";
pub const AP2_PAYMENT_OPEN: &str = "mandate.payment.open.1";
/// Signed mandate type identifiers indexed by role and delegation state.
pub const AP2_VERSIONS: [(&str, &str); 4] = [
    ("checkoutClosed", AP2_CHECKOUT_CLOSED),
    ("checkoutOpen", AP2_CHECKOUT_OPEN),
    ("paymentClosed", AP2_PAYMENT_CLOSED),
    ("paymentOpen", AP2_PAYMENT_OPEN),
];

/// Policy and signature errors expose a fixed diagnostic and no signed claims.
#[derive(Debug)]
pub struct Ap2Error {
    pub code: &'static str,
    pub message: &'static str,
}
impl std::fmt::Display for Ap2Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message)
    }
}
impl std::error::Error for Ap2Error {}
type Rejection = Box<dyn std::error::Error + Send + Sync>;
fn ap2error(code: &'static str, message: &'static str) -> Rejection {
    Box::new(Ap2Error { code, message })
}
fn invalid(reason: &'static str) -> Rejection {
    ap2error("invalid_credential", reason)
}
fn constraint() -> Rejection {
    ap2error("unresolved_constraint", "unresolved mandate constraint")
}
fn terms() -> Rejection {
    ap2error("mismatched_terms", "inconsistent checkout terms")
}
fn receipt_error() -> Rejection {
    ap2error("invalid_receipt", "invalid receipt")
}

/// DER signing key. ES256 and EdDSA take PKCS#8, RS256 takes PKCS#1.
pub struct Ap2ReceiptKey {
    pub algorithm: String,
    pub kid: Option<String>,
    pub der: Vec<u8>,
}

/// Optional additional policy run after the local verifier has matched the
/// amount, seller, checkout hash and delegated limits. Return a provider ID.
#[async_trait]
pub trait MandateVerifier: Send + Sync {
    fn name(&self) -> &str;
    fn supports(&self, mode: &str) -> bool;
    async fn verify_payment_mandate(
        &self,
        claims: &Value,
        hash: &str,
        payee: &Value,
        total: &Money,
    ) -> StoreResult<String>;
}
pub struct Ap2Verifier {
    merchant: Value,
    checkout_keys: Vec<Value>,
    payment_keys: Vec<Value>,
    /// Dedicated shop checkout signers. Empty by default. Wallet keys
    /// never authorize a merchant-priced checkout document.
    pub merchant_keys: Vec<Value>,
    pub receipt_key: Option<Ap2ReceiptKey>,
    pub receipt_issuer: Option<String>,
    /// Current time in milliseconds since the Unix epoch.
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub clock_skew_seconds: u64,
    pub credential_provider: Option<Arc<dyn MandateVerifier>>,
}
fn same_party(x: &Value, y: &Value) -> bool {
    if x.get("id").is_some() {
        return !field(x, "id").is_empty() && x["id"] == y["id"];
    }
    ["name", "website"]
        .iter()
        .all(|k| !field(x, k).trim().is_empty() && x[*k] == y[*k])
}
fn format(code: &str) -> StoreResult<MoneyFormat> {
    super::money::fiat_format(&code.to_ascii_uppercase())
}
fn amount(raw: &Value) -> Option<u64> {
    super::money::integer(raw)
}
fn positive(raw: &Value) -> Option<u64> {
    amount(raw).filter(|n| *n > 0)
}

/// Resolve the merchant's signed integer totals or legacy major-unit total.
pub fn read_checkout_total(value: &Value) -> StoreResult<Money> {
    let c = field(value, "currency");
    let t = &value["totals"];
    let tc = field(t, "currency");
    if !tc.is_empty() {
        if !c.is_empty() && c != tc {
            return Err(terms());
        }
        return Money::new(positive(&t["total"]).ok_or_else(terms)?, format(tc)?);
    }
    let major = value["total_price"]
        .as_f64()
        .filter(|n| *n > 0.0)
        .ok_or_else(terms)?;
    Money::parse(&major.to_string(), format(c)?)
}

/// Build unsigned merchant claims with a ten minute validity window.
pub fn checkout_payload(input: &Value) -> StoreResult<Value> {
    let items = input["items"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(terms)?;
    let code = input["currency"]
        .as_str()
        .unwrap_or_else(|| field(&items[0]["unit"]["format"], "code"));
    let asset = format(code)?;
    if asset.code != code {
        return Err(terms());
    }
    let mut n = 0;
    let mut lines = vec![];
    for l in items {
        let unit = assert_money(&l["unit"], true, None)?;
        let qty = positive(&l["quantity"]).ok_or_else(terms)?;
        let id = field(l, "id");
        if id.is_empty() || unit.format != asset || unit.minor > (MAX_MINOR - n) / qty {
            return Err(terms());
        }
        n += unit.minor * qty;
        let title = l["title"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
        lines.push(json!({"id":id,"quantity":qty,"product":{"id":id,"title":title}}));
    }
    if n == 0 {
        return Err(terms());
    }
    let now = now_ms() / 1000;
    let mut v = json!({"jti":uuid::Uuid::new_v4().to_string(),"merchant":input["merchant"],"currency":code,"iat":now,"exp":now+600,"line_items":lines,"totals":{"total":n,"currency":code}});
    if !field(input, "orderId").is_empty() {
        v["order_id"] = input["orderId"].clone()
    }
    Ok(v)
}
fn basket(lines: &Value) -> StoreResult<Vec<(&str, u64)>> {
    let mut keys = vec![];
    for l in lines
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(terms)?
    {
        let id = field(l, "id");
        if id.is_empty() {
            return Err(terms());
        }
        keys.push((id, positive(&l["quantity"]).ok_or_else(terms)?))
    }
    keys.sort_unstable();
    Ok(keys)
}
fn valid_receipt(kind: &str, c: &Value) -> bool {
    matches!(field(c, "status"), "Success" | "Error")
        && !field(c, "reference").is_empty()
        && match kind {
            "payment" => !field(c, "payment_id").is_empty(),
            "checkout" => c.get("payment_id").is_none(),
            _ => false,
        }
}

impl Ap2Verifier {
    pub fn new(
        merchant: Value,
        checkout_keys: Vec<Value>,
        payment_keys: Option<Vec<Value>>,
    ) -> StoreResult<Self> {
        if field(&merchant, "id").is_empty() {
            return Err(terms());
        }
        Ok(Self {
            merchant,
            payment_keys: payment_keys.unwrap_or_else(|| checkout_keys.clone()),
            checkout_keys,
            merchant_keys: Vec::new(),
            receipt_key: None,
            receipt_issuer: None,
            now: Arc::new(now_ms),
            clock_skew_seconds: 60,
            credential_provider: None,
        })
    }
    pub fn with_merchant_keys(mut self, keys: Vec<Value>) -> Self {
        self.merchant_keys = keys;
        self
    }
    fn issuer(&self) -> &str {
        self.receipt_issuer
            .as_deref()
            .unwrap_or_else(|| self.merchant_id())
    }
    /// Bind signed terms to the merchant's authoritative view of this basket.
    pub fn verify_checkout_mandate(
        &self,
        presentation: &str,
        options: &Value,
    ) -> StoreResult<Value> {
        let ev = self.evidence(true, presentation, options)?;
        let jwt = field(options, "checkoutJwt");
        let hash = claims::digest(jwt);
        if jwt.is_empty() || ev.claims["checkout_jwt"] != jwt || ev.claims["checkout_hash"] != hash
        {
            return Err(terms());
        }
        let doc = self.check(jwt, &self.merchant_keys, true, false)?;
        if doc.get("aud").is_some_and(|aud| aud != self.merchant_id()) {
            return Err(terms());
        }
        let view = &options["expected"];
        if !same_party(&doc["merchant"], &self.merchant)
            || view["merchantId"] != self.merchant_id()
            || read_checkout_total(&doc)? != assert_money(&view["total"], false, None)?
        {
            return Err(terms());
        }
        if let Some(revision) = view.get("revision") {
            let current = match &doc["revision"] {
                Value::String(s) => s.clone(),
                Value::Number(_) => amount(&doc["revision"]).ok_or_else(terms)?.to_string(),
                _ => return Err(terms()),
            };
            if revision != &current {
                return Err(terms());
            }
        }
        if let Some(items) = view.get("lineItems")
            && basket(items)? != basket(&doc["line_items"])?
        {
            return Err(terms());
        }
        self.constraints(true, &ev.limits, &doc, &[])?;
        let mut fields = json!({"status":"Success","reference":ev.hash});
        if doc["order_id"].is_string() {
            fields["order_id"] = doc["order_id"].clone()
        }
        let receipt = self.issue_receipt("checkout", &fields)?;
        Ok(
            json!({"checkoutJwt":jwt,"checkoutHash":hash,"checkout":doc,"mode":ev.mode,"receipt":receipt,
            "openCheckoutHashes":ev.open_hashes,"openClaimHashes":ev.issuer_hashes}),
        )
    }
    /// Verify a mandate for exactly the amount and checkout the merchant approved.
    pub async fn verify_payment_mandate(
        &self,
        presentation: &str,
        options: &Value,
    ) -> StoreResult<Value> {
        let hash = field(options, "checkoutHash");
        let payee = &options["payee"];
        let total = assert_money(&options["amount"], false, None)?;
        if hash.is_empty()
            || format(&total.format.code)? != total.format
            || !same_party(payee, &self.merchant)
        {
            return Err(terms());
        }
        let ev = self.evidence(false, presentation, options)?;
        let stated = &ev.claims["payment_amount"];
        if ev.claims["transaction_id"] != hash
            || !same_party(&ev.claims["payee"], payee)
            || amount(&stated["amount"]) != Some(total.minor)
            || stated["currency"] != total.format.code
        {
            return Err(terms());
        }
        if let Some(when) = ev.claims.get("execution_date")
            && constraints::date(when)? > (self.now)()
        {
            return Err(constraint());
        }
        let hashes = options
            .get("openCheckoutHashes")
            .map(|v| v.as_array().map(Vec::as_slice).ok_or_else(constraint))
            .transpose()?
            .unwrap_or(&[]);
        self.constraints(false, &ev.limits, &ev.claims, hashes)?;
        let (authority, reference) = if let Some(provider) = &self.credential_provider {
            if !provider.supports(ev.mode) {
                return Err(ap2error("unsupported_mode", "unsupported payment mode"));
            }
            let id = provider
                .verify_payment_mandate(&ev.claims, hash, payee, &total)
                .await
                .ok()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ap2error("invalid_mandate", "the provider declined this mandate"))?;
            (provider.name(), id)
        } else {
            ("local-crypto", ev.hash.clone())
        };
        let receipt = self.issue_receipt(
            "payment",
            &json!({"status":"Success","reference":ev.hash,"payment_id":reference}),
        )?;
        Ok(
            json!({"checkoutHash":hash,"payee":payee,"amount":total,"mode":ev.mode,"verifiedBy":authority,"reference":reference,"receipt":receipt,"openClaimHashes":ev.issuer_hashes}),
        )
    }
    pub fn issue_receipt(&self, kind: &str, fields: &Value) -> StoreResult<String> {
        if !valid_receipt(kind, fields) {
            return Err(receipt_error());
        }
        let mut payload = json!({"iss":self.issuer(),"iat":(self.now)()/1000});
        for key in [
            "status",
            "reference",
            "error",
            "error_description",
            "order_id",
            "payment_id",
            "psp_confirmation_id",
        ] {
            if let Some(v) = fields.get(key) {
                payload[key] = v.clone()
            }
        }
        claims::sign(
            self.receipt_key.as_ref().ok_or_else(receipt_error)?,
            &payload,
        )
    }
    pub fn verify_receipt(
        &self,
        receipt: &str,
        keys: &[Value],
        kind: &str,
        mandate_hash: Option<&str>,
    ) -> StoreResult<Value> {
        let v = self.check(receipt, keys, false, false)?;
        if v.get("iat").is_none()
            || v["iss"] != self.issuer()
            || !valid_receipt(kind, &v)
            || mandate_hash.is_some_and(|s| v["reference"] != s)
        {
            return Err(receipt_error());
        }
        Ok(v)
    }
}

#[async_trait]
impl ConsentVerifier for Ap2Verifier {
    fn merchant_id(&self) -> &str {
        field(&self.merchant, "id")
    }
    async fn verify_pair(
        &self,
        mandates: &Value,
        total: &Money,
        items: &Value,
    ) -> StoreResult<Value> {
        let mut co = json!({"checkoutJwt":mandates["checkoutJwt"],"expected":{"merchantId":self.merchant_id(),"total":total,"lineItems":items}});
        if !mandates["openCheckout"].is_null() {
            co["openMandates"] = mandates["openCheckout"].clone()
        }
        let checkout = self.verify_checkout_mandate(field(mandates, "checkout"), &co)?;
        let mut po = json!({"checkoutHash":checkout["checkoutHash"],"openCheckoutHashes":checkout["openCheckoutHashes"],"payee":self.merchant,"amount":total});
        if !mandates["openPayment"].is_null() {
            po["openMandates"] = mandates["openPayment"].clone()
        }
        let payment = self
            .verify_payment_mandate(field(mandates, "payment"), &po)
            .await?;
        Ok(
            json!({"checkoutReceipt":checkout["receipt"],"paymentReceipt":payment["receipt"],"checkoutHash":checkout["checkoutHash"],
            "openClaimHashes":checkout["openClaimHashes"].as_array().into_iter().flatten().chain(payment["openClaimHashes"].as_array().into_iter().flatten()).collect::<Vec<_>>()}),
        )
    }
}

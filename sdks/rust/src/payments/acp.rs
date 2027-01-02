//! Experimental ACP. All routes go through a host-owned payment engine.
use super::{
    Money, MoneyFormat, PaymentsEngine,
    budget::{now_ms, stamp},
    engine::{component, field},
    lease::Lease,
};
use crate::{
    gateway::{AgentGateway, GatewayError, GatewayResult, HttpRequest, Principal},
    operations::hash_arguments,
    state::{SharedStore, StoreResult},
};
use async_trait::async_trait;
use axum::{
    http::{HeaderName, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::{collections::HashSet, panic::AssertUnwindSafe, sync::Arc, time::Duration};
use uuid::Uuid;

const MAX_RECORD: usize = 1024 * 1024;
const LEASE: Duration = Duration::from_secs(30);

pub const ACP_SNAPSHOT: &str = "2026-04-17";
pub const ACP_SUPPORTED_VERSIONS: [&str; 2] = [ACP_SNAPSHOT, "2026-01-16"];

#[derive(Clone, PartialEq, Eq, Ord, PartialOrd)]
pub struct AcpItem {
    pub id: String,
    pub quantity: u64,
}
#[derive(Clone)]
pub struct AcpPricedItem {
    pub item: AcpItem,
    pub unit_amount: u64,
    pub name: Option<String>,
}
pub struct AcpTotals {
    pub currency: String,
    pub subtotal: u64,
    pub total: u64,
    pub tax: u64,
    pub discount: u64,
    pub shipping: u64,
}
pub struct AcpTokenInput<'a> {
    pub handler_id: &'a str,
    pub token: &'a str,
    pub principal_id: &'a str,
    pub amount: &'a Money,
    pub session: &'a Value,
}
/// Charge only host-calculated prices. Persist redemption and order records
/// in your own service so retries with the same session and operation are safe.
#[async_trait]
pub trait AcpMerchantHost: Send + Sync {
    fn name(&self) -> &str;
    fn currency(&self) -> &str;
    async fn line_items(&self, items: &[AcpItem]) -> StoreResult<Vec<AcpPricedItem>>;
    async fn totals(&self, items: &[AcpPricedItem]) -> StoreResult<AcpTotals>;
    /// Reprice the validated selection. Implement this for multiple
    /// fulfillment choices. A single default may keep using `totals`.
    async fn totals_for_selection(
        &self,
        items: &[AcpPricedItem],
        selected: &[Value],
    ) -> StoreResult<AcpTotals> {
        if !selected.is_empty() && self.fulfillment_options().len() != 1 {
            return Err("merchant must price fulfillment options".into());
        }
        self.totals(items).await
    }
    fn handlers(&self) -> Vec<Value>;
    fn fulfillment_options(&self) -> Vec<Value> {
        vec![]
    }
    async fn validate_token(&self, _input: AcpTokenInput<'_>) -> StoreResult<()> {
        Ok(())
    }
    async fn redeem_token(&self, input: AcpTokenInput<'_>) -> StoreResult<String>;
    async fn sign_checkout(&self, _terms: Value) -> StoreResult<Option<String>> {
        Ok(None)
    }
    async fn create_order(
        &self,
        session: &Value,
        reference: &str,
        operation_id: &str,
    ) -> StoreResult<Value>;
    async fn get_order(&self, _id: &str) -> StoreResult<Option<Value>> {
        Ok(None)
    }
}
pub type AcpMethod = Arc<dyn Fn(&Value) -> Option<String> + Send + Sync>;
pub struct AcpSurface {
    pub engine: Arc<PaymentsEngine>,
    pub store: SharedStore,
    pub merchant: Arc<dyn AcpMerchantHost>,
    pub prefix: String,
    pub method: Option<AcpMethod>,
    pub require_ap2: bool,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub session_ttl: Duration,
    pub idempotency_ttl: Duration,
}

struct Reply {
    status: u16,
    body: Value,
    headers: Value,
    cache: bool,
}
impl Reply {
    fn new(status: u16, body: Value) -> Self {
        Self {
            status,
            body,
            headers: json!({}),
            cache: false,
        }
    }
    fn header(mut self, name: &str, value: &str) -> Self {
        self.headers[name] = json!(value);
        self
    }
    fn cache(mut self) -> Self {
        self.cache = true;
        self
    }
    fn param(mut self, name: &str) -> Self {
        self.body["param"] = json!(name);
        self
    }
    fn respond(self) -> Response {
        let mut res = (
            StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            [
                ("cache-control", "private, no-store"),
                ("content-type", "application/json; charset=utf-8"),
            ],
            self.body.to_string(),
        )
            .into_response();
        if let Some(h) = self.headers.as_object() {
            for (k, v) in h {
                if let (Ok(key), Ok(val)) = (
                    HeaderName::try_from(k),
                    HeaderValue::try_from(v.as_str().unwrap_or("")),
                ) {
                    res.headers_mut().insert(key, val);
                }
            }
        }
        res
    }
}
fn view(rec: &Value) -> Value {
    let mut session = rec["session"].clone();
    if rec["order"].is_object() {
        session["order"] = rec["order"].clone()
    }
    if rec["checkoutJwt"].is_string() {
        session["ap2_checkout_jwt"] = rec["checkoutJwt"].clone()
    }
    session
}
fn ok(rec: &Value) -> Reply {
    Reply::new(200, view(rec)).cache()
}
fn error(status: u16, code: &str, message: &str) -> Reply {
    Reply::new(
        status,
        json!({"type":if status>=500{"processing_error"}else{"invalid_request"},"code":code,"message":message}),
    )
}
fn busy() -> Reply {
    error(
        409,
        "idempotency_in_flight",
        "A request with this Idempotency-Key is currently being processed",
    )
    .header("Retry-After", "1")
}
fn replay(old: &Value, hash: &str) -> StoreResult<Reply> {
    if old["processing"] == true {
        return Ok(busy());
    }
    if old["requestHash"] != hash {
        return Ok(error(
            422,
            "idempotency_conflict",
            "Idempotency-Key has already been used with a different request body",
        ));
    }
    let mut r = Reply::new(
        serde_json::from_value(old["status"].clone())?,
        old["body"].clone(),
    );
    r.headers = old["headers"].clone();
    Ok(r.header("Idempotent-Replayed", "true"))
}
pub(super) fn line(kind: &str, text: &str, amount: i64) -> Value {
    json!({"type":kind,"display_text":text,"amount":amount})
}
fn validate_selection(selected: &[Value], offered: &[Value], items: &[AcpItem]) -> StoreResult<()> {
    let mut ids = HashSet::new();
    let mut assigned = HashSet::new();
    for choice in selected {
        let (id, kind, part) = if let Some(id) = choice.as_str() {
            (id, None, None)
        } else {
            let kind = choice["type"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("missing fulfillment type")?;
            let part = &choice[kind];
            if !part.is_object() {
                return Err("invalid fulfillment selection".into());
            }
            (field(part, "option_id"), Some(kind), Some(part))
        };
        if id.is_empty() || !ids.insert(id) {
            return Err("invalid or duplicate fulfillment option".into());
        }
        let mut options = offered.iter().filter(|o| o["id"] == id);
        let option = options.next().ok_or("unknown fulfillment option")?;
        if options.next().is_some() || kind.is_some_and(|s| option["type"] != s) {
            return Err("ambiguous fulfillment option".into());
        }
        if let Some(list) = part.and_then(|v| v.get("item_ids")) {
            let ids = list
                .as_array()
                .filter(|list| !list.is_empty())
                .ok_or("missing item ids")?;
            for id in ids {
                let value = id.as_str().ok_or("invalid item id")?;
                if !items.iter().any(|item| item.id == value) || !assigned.insert(value) {
                    return Err("invalid or duplicate fulfillment item".into());
                }
            }
        }
    }
    Ok(())
}

fn log_merchant(rec: &Value, operation: &str, stage: &str, error: &str, token: &str) {
    // Operator logs carry context. Responses stay generic and logs never
    // need a payment credential or a shopper's full request.
    let detail = error.replace(token, "[credential]");
    eprintln!(
        "agentgate ACP {stage} session={} operation={} failed: {:?}",
        field(&rec["session"], "id"),
        operation,
        detail.chars().take(512).collect::<String>()
    );
}

fn total(session: &Value) -> StoreResult<u64> {
    session["totals"]
        .as_array()
        .and_then(|lines| lines.iter().find(|l| l["type"] == "total"))
        .and_then(|l| l["amount"].as_u64())
        .ok_or_else(|| "missing checkout total".into())
}
#[derive(PartialEq, Eq)]
enum AttemptState {
    Unpaid,
    Failed,
    PossiblyDispatched,
}

// Cancelling a running operation cannot undo a provider call. Keep the same
// attempt key until the provider confirms what happened.
fn attempt_state(row: Option<&Value>) -> AttemptState {
    let Some(row) = row else {
        return AttemptState::Unpaid;
    };
    if row["tool"] != "acp__checkout_complete" {
        return AttemptState::PossiblyDispatched;
    }
    match field(row, "status") {
        "pending" => AttemptState::Unpaid,
        "failed" => AttemptState::Failed,
        "cancelled" if row["cancelledFrom"] != "running" => AttemptState::Failed,
        "reconciled" if row["reconciledAs"] == "failed" => AttemptState::Failed,
        _ => AttemptState::PossiblyDispatched,
    }
}

fn advance_attempt(rec: &mut Value) -> StoreResult<()> {
    rec["paymentAttempt"] = json!(
        rec["paymentAttempt"]
            .as_u64()
            .unwrap_or(0)
            .checked_add(1)
            .ok_or("too many payment attempts")?
    );
    Ok(())
}

fn renewal(rec: &mut Value, status: &str, ts: String) {
    rec["session"]["status"] = json!(status);
    rec["session"]["updated_at"] = json!(ts)
}
fn epoch(raw: &Value) -> StoreResult<i64> {
    Ok(chrono::DateTime::parse_from_rfc3339(field(raw, "expires_at"))?.timestamp_millis())
}
impl AcpSurface {
    pub fn new(
        engine: Arc<PaymentsEngine>,
        merchant: Arc<dyn AcpMerchantHost>,
        store: SharedStore,
    ) -> Self {
        Self {
            engine,
            merchant,
            store,
            prefix: "/checkout_sessions".into(),
            method: None,
            require_ap2: false,
            now: Arc::new(now_ms),
            session_ttl: Duration::from_secs(86400),
            idempotency_ttl: Duration::from_secs(86400),
        }
    }
    fn format(&self) -> StoreResult<MoneyFormat> {
        super::money::fiat_format(self.merchant.currency())
    }
    pub async fn load(&self, id: &str) -> StoreResult<Option<Value>> {
        self.store.get(&format!("acp:session:{id}")).await
    }
    async fn owned(&self, who: &Principal, id: &str) -> StoreResult<Option<Value>> {
        Ok(self
            .load(id)
            .await?
            .filter(|r| r["principalId"] == who.id && r["session"]["id"] == id))
    }
    pub async fn save(&self, rec: &Value) -> StoreResult<()> {
        if serde_json::to_vec(rec)?.len() > MAX_RECORD {
            return Err("checkout exceeds one MiB".into());
        }
        let ttl = if rec["session"]["status"] == "complete_in_progress" {
            self.session_ttl.max(Duration::from_secs(86400))
        } else {
            self.session_ttl
        };
        self.store
            .set(
                &format!("acp:session:{}", field(&rec["session"], "id")),
                rec.clone(),
                Some(ttl),
            )
            .await
    }
    async fn price(&self, rec: &mut Value, body: &Value, create: bool) -> StoreResult<()> {
        let raw = if !create && body["line_items"].is_null() {
            &rec["session"]["line_items"]
        } else {
            &body["line_items"]
        };
        let mut items = Vec::new();
        for row in raw
            .as_array()
            .filter(|v| v.len() <= 500)
            .ok_or("invalid cart size")?
        {
            let id = field(row, "id");
            let n = row["quantity"].as_f64().ok_or("quantity required")?;
            if id.is_empty() || !(1.0..=1000.0).contains(&n) || n.fract() != 0.0 {
                return Err("invalid item".into());
            }
            items.push(AcpItem {
                id: id.into(),
                quantity: n as u64,
            })
        }
        if items.is_empty() {
            return Err("no items".into());
        }
        let selected = body
            .get("selected_fulfillment_options")
            .or_else(|| rec["session"].get("selected_fulfillment_options"))
            .map(|v| v.as_array().cloned().ok_or("invalid fulfillment options"))
            .transpose()?
            .unwrap_or_default();
        let offered = self.merchant.fulfillment_options();
        validate_selection(&selected, &offered, &items)?;
        let lines = self.merchant.line_items(&items).await?;
        let mut actual: Vec<_> = lines.iter().map(|l| l.item.clone()).collect();
        actual.sort();
        items.sort();
        if actual != items {
            return Err("merchant priced a different basket".into());
        }
        let mut subtotal = 0u64;
        let mut priced = vec![];
        let mut terms = vec![];
        for l in &lines {
            let id = &l.item.id;
            let n = l.item.quantity;
            let unit = l.unit_amount;
            let amount = unit.checked_mul(n).ok_or("amount overflow")?;
            subtotal = subtotal.checked_add(amount).ok_or("amount overflow")?;
            Money::new(subtotal, self.format()?)?;
            let mut p = json!({"id":id,"item":{"id":id},"quantity":n,"unit_amount":unit,
        "totals":[line("items_base_amount","Item(s) total",amount as i64),line("total","Total",amount as i64)]});
            if let Some(name) = &l.name {
                p["name"] = json!(name)
            }
            priced.push(p);
            terms.push(json!({"id":id,"quantity":n,"unit_amount":unit,"subtotal":amount}));
        }
        let t = self
            .merchant
            .totals_for_selection(&lines, &selected)
            .await?;
        for n in [t.total, t.shipping, t.tax, t.discount] {
            Money::new(n, self.format()?)?;
        }
        if t.currency != self.merchant.currency()
            || t.subtotal != subtotal
            || t.total == 0
            || t.total + t.discount != subtotal + t.tax + t.shipping
        {
            return Err("inconsistent totals".into());
        }
        let mut totals = vec![line("items_base_amount", "Item(s) total", subtotal as i64)];
        if t.discount > 0 {
            totals.push(line("discount", "Discount", -(t.discount as i64)))
        }
        totals.push(line(
            "subtotal",
            "Subtotal",
            subtotal as i64 - t.discount as i64,
        ));
        if t.shipping > 0 {
            totals.push(line("fulfillment", "Fulfillment", t.shipping as i64))
        }
        if t.tax > 0 {
            totals.push(line("tax", "Tax", t.tax as i64))
        }
        totals.push(line("total", "Total", t.total as i64));
        let priced = Value::Array(priced);
        if !create {
            if total(&rec["session"])? != t.total
                || rec["session"]["line_items"] != priced
                || rec["session"]["selected_fulfillment_options"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or(&[])
                    != selected.as_slice()
            {
                rec["revision"] = json!(
                    rec["revision"]
                        .as_u64()
                        .and_then(|n| n.checked_add(1))
                        .ok_or("invalid revision")?
                );
                rec.as_object_mut().ok_or("invalid record")?.remove("order");
                rec.as_object_mut()
                    .ok_or("invalid record")?
                    .remove("paymentAttempt");
                rec["session"]["links"] = json!([]);
                rec["session"]["messages"] = json!([{"type":"warning","code":"price_change","content_type":"plain",
           "content":"The total changed: a previous approval or payment attempt no longer applies to these terms."}]);
            }
            rec["session"]["updated_at"] = json!(stamp((self.now)())?);
        }
        rec["session"]["fulfillment_options"] = Value::Array(offered);
        if body.get("selected_fulfillment_options").is_some() {
            rec["session"]["selected_fulfillment_options"] = Value::Array(selected);
        }
        for k in ["buyer", "fulfillment_details"] {
            if let Some(data) = body.get(k)
                && (!create || !data.is_null())
            {
                rec["session"][k] = data.clone()
            }
        }
        rec["session"]["status"] = json!(if self.merchant.handlers().is_empty() {
            "not_ready_for_payment"
        } else {
            "ready_for_payment"
        });
        rec["session"]["line_items"] = priced;
        rec["session"]["totals"] = Value::Array(totals);
        rec.as_object_mut()
            .ok_or("invalid record")?
            .remove("checkoutJwt");
        if let Some(jwt)=self.merchant.sign_checkout(json!({"id":rec["session"]["id"],"merchant":self.merchant.name(),"currency":t.currency,
       "line_items":terms,"total":t.total,"revision":rec["revision"]})).await?{rec["checkoutJwt"]=json!(jwt)}
        Ok(())
    }
    async fn quote(&self, rec: &mut Value, body: &Value, create: bool) -> StoreResult<Reply> {
        if self.price(rec, body, create).await.is_err()
            || serde_json::to_vec(rec)?.len() > MAX_RECORD
        {
            return Ok(error(
                400,
                "invalid_checkout",
                "The merchant could not price or sign the requested checkout",
            ));
        }
        self.save(rec).await?;
        Ok(ok(rec))
    }
    async fn create(
        &self,
        who: &Principal,
        body: &Value,
        idem: &str,
        request_id: &str,
    ) -> StoreResult<Reply> {
        if !body["line_items"].is_array() {
            return Ok(
                error(400, "missing_line_items", "line_items is required").param("$.line_items")
            );
        }
        let ts = (self.now)();
        let expires = ts
            .checked_add(i64::try_from(self.session_ttl.as_millis())?)
            .ok_or("expiration overflow")?;
        let mut session = json!({"id":format!("cs_{}",Uuid::new_v4()),"protocol":{"version":ACP_SNAPSHOT},"currency":self.merchant.currency(),
     "created_at":stamp(ts)?,"updated_at":stamp(ts)?,"expires_at":stamp(expires)?,
     "fulfillment_options":self.merchant.fulfillment_options(),"messages":[],"links":[],"capabilities":{"payment":{"handlers":self.merchant.handlers()}}});
        if !body["metadata"].is_null() {
            session["metadata"] = body["metadata"].clone()
        }
        let mut rec = json!({"session":session,"principalId":who.id,"revision":1,"createdAt":ts});
        let mut r = self.quote(&mut rec, body, true).await?;
        if r.status == 200 {
            r.status = 201;
            r = r.header("Idempotency-Key", idem);
            if !request_id.is_empty() {
                r = r.header("Request-Id", request_id)
            }
        }
        Ok(r)
    }

    async fn mark(
        &self,
        rec: &mut Value,
        status: &str,
        code: &str,
        message: &str,
    ) -> StoreResult<()> {
        let mut line = json!({"type":"error","code":code,"content_type":"plain","content":message});
        if code == "approval_required" {
            line["resolution"] = json!("requires_buyer_review")
        }
        renewal(rec, status, stamp((self.now)())?);
        rec["session"]["messages"] = json!([line]);
        self.save(rec).await
    }
    async fn complete(
        &self,
        g: &AgentGateway,
        p: &Principal,
        rec: &mut Value,
        body: &Value,
    ) -> StoreResult<Reply> {
        let s = &rec["session"];
        if s["status"] == "completed" {
            return Ok(ok(rec));
        }
        if s["status"] == "canceled" {
            return Ok(error(409, "session_canceled", "The checkout was canceled"));
        }
        let pd = &body["payment_data"];
        let handler_id = field(pd, "handler_id");
        let alias = pd.get("token");
        // The legacy credential is valid only when no instrument was sent.
        // An incomplete instrument must never silently select another token.
        let token = match pd.get("instrument") {
            None => alias,
            Some(instrument) => {
                let token = instrument.pointer("/credential/token");
                if token.is_some() && alias.is_some() && token != alias {
                    return Ok(error(
                        400,
                        "invalid_payment_token",
                        "Conflicting payment credentials",
                    )
                    .param("$.payment_data"));
                }
                token
            }
        }
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty())
        .unwrap_or("");
        if handler_id.is_empty() || token.is_empty() {
            return Ok(error(
                400,
                "missing_payment_data",
                "payment_data with handler_id and token is required",
            )
            .param("$.payment_data"));
        }
        let Some(handler) = self
            .merchant
            .handlers()
            .into_iter()
            .find(|h| h["id"] == handler_id)
        else {
            return Ok(error(400, "unsupported_handler", "Unknown payment handler"));
        };
        let method = match self.method.as_ref() {
            Some(map) => map(&handler),
            None => Some(handler_id.to_owned()),
        };
        let Some(method) =
            method.filter(|s| !s.trim().is_empty() && self.engine.method(Some(s)).is_ok())
        else {
            return Ok(error(
                400,
                "unsupported_handler",
                "No payment method is configured for this handler",
            ));
        };
        let recovery = s["status"] == "complete_in_progress";
        let previous = field(s, "status").to_owned();
        if let Some(buyer) = body.get("buyer") {
            if !buyer.is_object() || (recovery && buyer != &s["buyer"]) {
                return Ok(error(
                    400,
                    "invalid_buyer",
                    "Buyer information is invalid for this checkout",
                ));
            }
            rec["session"]["buyer"] = buyer.clone();
        }
        let s = &rec["session"];
        let m = &body["mandates"];
        let mut mandates = None;
        if m["checkout"].is_string() && m["payment"].is_string() {
            if !rec["checkoutJwt"].is_string() {
                return Ok(error(
                    500,
                    "checkout_not_signed",
                    "The merchant has no signed checkout",
                ));
            }
            if m.get("checkout_jwt")
                .is_some_and(|v| v != &rec["checkoutJwt"])
            {
                return Ok(error(
                    400,
                    "checkout_mismatch",
                    "The mandates are bound to a different checkout",
                ));
            }
            let mut pair = json!({"checkout":m["checkout"],"payment":m["payment"],"checkoutJwt":rec["checkoutJwt"]});
            for (k, key) in [
                ("open_checkout", "openCheckout"),
                ("open_payment", "openPayment"),
            ] {
                if m[k].is_array() {
                    pair[key] = m[k].clone()
                }
            }
            mandates = Some(pair);
        } else if self.require_ap2 || self.engine.ap2.is_some() {
            return Ok(error(
                400,
                "ap2_mandate_required",
                "This merchant requires AP2 Checkout and Payment Mandates",
            )
            .param("$.mandates"));
        }
        let amount = Money::new(total(s)?, self.format()?)?;
        if rec["redemption"].is_null()
            && self
                .merchant
                .validate_token(AcpTokenInput {
                    handler_id,
                    token,
                    principal_id: &p.id,
                    amount: &amount,
                    session: s,
                })
                .await
                .is_err()
        {
            return Ok(error(
                400,
                "invalid_payment_token",
                "The payment token is invalid for this checkout",
            ));
        }

        let id = field(s, "id");
        let revision = &rec["revision"];
        let mut items = vec![];
        for line in s["line_items"].as_array().ok_or("missing items")? {
            let unit = Money::new(
                line["unit_amount"].as_u64().ok_or("invalid price")?,
                self.format()?,
            )?;
            items.push(json!({"id":line["id"],"quantity":line["quantity"],"unit":unit}))
        }
        let attempt = rec["paymentAttempt"].as_u64().unwrap_or(0);
        let raw = if attempt == 0 {
            format!("acp:{id}:r{revision}")
        } else {
            format!("acp:{id}:r{revision}:a{attempt}")
        };
        let mut input = json!({"action":"checkout:complete","merchant":self.merchant.name(),"items":items,"total":amount,
           "idempotencyKey":raw,"method":method,"tool":"acp__checkout_complete","description":format!("ACP checkout {id} revision {revision}")});
        if let Some(m) = mandates {
            input["mandates"] = m
        }
        if recovery && (self.now)() >= epoch(s)? {
            let prior = self.engine.attempt(p, &raw).await?;
            if attempt_state(prior.as_ref()) != AttemptState::PossiblyDispatched {
                rec["session"]["status"] = json!("expired");
                self.save(rec).await?;
                return Ok(error(
                    409,
                    "session_expired",
                    "The checkout expired before payment",
                ));
            }
        }
        renewal(rec, "complete_in_progress", stamp((self.now)())?);
        if serde_json::to_vec(rec)?.len() > MAX_RECORD {
            return Ok(error(
                400,
                "invalid_checkout",
                "Checkout record is too large",
            ));
        }
        self.save(rec).await?;
        let out = match AssertUnwindSafe(self.engine.pay(p, &input))
            .catch_unwind()
            .await
        {
            Ok(Ok(out)) => out,
            result => {
                let message = match result {
                    Ok(Err(e)) => e.to_string(),
                    _ => "payment callback panicked".to_owned(),
                };
                log_merchant(rec, &raw, "payment", &message, token);
                let attempt = self.engine.attempt(p, &raw).await?;
                let state = attempt_state(attempt.as_ref());
                if state != AttemptState::PossiblyDispatched {
                    if state == AttemptState::Failed {
                        advance_attempt(rec)?;
                    }
                    renewal(
                        rec,
                        if recovery {
                            "ready_for_payment"
                        } else {
                            &previous
                        },
                        stamp((self.now)())?,
                    );
                    self.save(rec).await?;
                }
                return Ok(error(
                    502,
                    "payment_engine_error",
                    "The payment could not be processed",
                ));
            }
        };
        let note = field(&out, "note");
        match field(&out, "result") {
            "needs-approval" => {
                let url = field(&out, "approvalUrl");
                rec["session"]["links"] = json!([]);
                self.mark(rec,if recovery{"complete_in_progress"}else{"pending_approval"},"approval_required",
          &format!("A human must approve this payment at {url} - then retry complete with the same Idempotency-Key.")).await?;
                return Ok(Reply::new(202, view(rec)).header("Location", url));
            }
            "needs-reconcile" => {
                let op = field(&out, "operationId");
                self.mark(rec,"complete_in_progress","intervention_required",&format!("The payment outcome is unknown (operation {op}). It will be reconciled before any new payment; do not pay again.")).await?;
                return Ok(Reply::new(409, view(rec)));
            }
            "declined" => {
                let attempt = self.engine.attempt(p, &raw).await?;
                let definitive = attempt_state(attempt.as_ref()) == AttemptState::Failed;
                if definitive {
                    advance_attempt(rec)?;
                }
                self.mark(
                    rec,
                    if recovery && !definitive {
                        "complete_in_progress"
                    } else {
                        "ready_for_payment"
                    },
                    "payment_declined",
                    note,
                )
                .await?;
                return Ok(if note.starts_with("AP2:") {
                    error(400, "ap2_mandate_rejected", note)
                } else {
                    error(402, "payment_declined", note)
                });
            }
            "failed" => {
                if out["definitive"] == true {
                    advance_attempt(rec)?;
                }
                self.mark(rec, "ready_for_payment", "invalid", note).await?;
                return Ok(error(502, "payment_failed", note));
            }
            "paid" | "already-paid" => {}
            _ => return Err("unknown payment state".into()),
        }
        if out["receipt"]["status"] == "refunded" {
            self.mark(
                rec,
                "canceled",
                "payment_declined",
                "The payment was refunded. No order will be created.",
            )
            .await?;
            return Ok(error(
                409,
                "payment_refunded",
                "The payment was refunded. No order was created.",
            ));
        }
        let op = out["receipt"]["operationId"]
            .as_str()
            .ok_or("missing operation")?;
        if rec["redemption"].is_null() {
            let reference = self
                .merchant
                .redeem_token(AcpTokenInput {
                    handler_id,
                    token,
                    principal_id: &p.id,
                    amount: &amount,
                    session: &rec["session"],
                })
                .await;
            if let Err(e) = &reference {
                log_merchant(rec, op, "token redemption", &e.to_string(), token)
            }
            let Some(value) = reference.ok().filter(|s| !s.is_empty()) else {
                self.mark(rec,"complete_in_progress","intervention_required",&format!("Payment succeeded ({op}) but the payment token could not be redeemed. Retry complete to recover.")).await?;
                return Ok(error(
                    500,
                    "redemption_failed",
                    "The payment token could not be redeemed",
                ));
            };
            rec["redemption"] = json!({"reference":value});
            self.save(rec).await?;
        }
        if !rec["order"].is_object() {
            let order = self
                .merchant
                .create_order(&rec["session"], field(&rec["redemption"], "reference"), op)
                .await;
            if let Err(e) = &order {
                log_merchant(rec, op, "order creation", &e.to_string(), token)
            }
            let Some(v) = order.ok().filter(|o| !field(o, "id").is_empty()) else {
                self.mark(rec,"complete_in_progress","intervention_required",&format!("Payment succeeded ({op}) but the order could not be created. Recover with the same Idempotency-Key.")).await?;
                return Ok(error(500, "order_failed", "The order could not be created"));
            };
            rec["order"] = v;
        }
        renewal(rec, "completed", stamp((self.now)())?);
        rec["session"]["links"] = json!([]);
        rec["session"]["messages"] = json!([]);
        self.save(rec).await?;
        g.emit(
            json!({"type":"tool_call","tool":"acp__checkout_complete","agent":p.name,"ok":true}),
        );
        Ok(ok(rec))
    }
    async fn change(
        &self,
        g: &AgentGateway,
        p: &Principal,
        rec: &mut Value,
        action: &str,
        body: &Value,
    ) -> StoreResult<Reply> {
        let s = &rec["session"];
        let status = field(s, "status");
        let closed = matches!(status, "completed" | "canceled");
        let ts = (self.now)();
        if !closed && status != "complete_in_progress" && ts >= epoch(s)? {
            let msg = format!("Checkout session '{}' expired", field(s, "id"));
            rec["session"]["status"] = json!("expired");
            self.save(rec).await?;
            return Ok(error(409, "session_expired", &msg).cache());
        }
        if action == "complete" {
            return self.complete(g, p, rec, body).await;
        }
        if status == "complete_in_progress" {
            return Ok(error(
                409,
                "payment_in_progress",
                "A payment is in progress or awaiting reconciliation",
            ));
        }
        if action == "cancel" {
            if status == "completed" {
                return Ok(error(
                    409,
                    "session_completed",
                    "The checkout already completed; a refund is a separate operation",
                ));
            }
            if !closed {
                renewal(rec, "canceled", stamp(ts)?);
                self.save(rec).await?
            }
            return Ok(ok(rec));
        }
        if closed {
            return Ok(error(409, "session_closed", "The checkout is closed"));
        }
        self.quote(rec, body, false).await
    }

    async fn dispatch(
        &self,
        g: &AgentGateway,
        req: &HttpRequest,
        p: &Principal,
    ) -> StoreResult<Reply> {
        let header = |name: &str| {
            req.headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .trim()
        };
        let version = header("api-version");
        if version.is_empty() {
            return Ok(error(
                400,
                "api_version_required",
                "API-Version header is required",
            ));
        }
        if !ACP_SUPPORTED_VERSIONS.contains(&version) {
            return Ok(error(
                400,
                "unsupported_api_version",
                "Unsupported API-Version",
            ));
        }
        let path = req
            .uri
            .path()
            .strip_prefix(&g.path(&self.prefix))
            .ok_or("unknown checkout route")?
            .trim_start_matches('/');
        let invalid = || {
            error(
                400,
                "invalid_session_id",
                "A single checkout session id is required",
            )
        };
        let Ok(tail) = percent_encoding::percent_decode_str(path).decode_utf8() else {
            return Ok(invalid());
        };
        if path.to_ascii_lowercase().contains("%2f") {
            return Ok(invalid());
        }
        let (id, action) = if req.method == Method::GET {
            if tail.is_empty() || tail.contains('/') {
                return Ok(invalid());
            }
            (tail.as_ref(), "get")
        } else if let Some((id, action)) = tail.split_once('/') {
            if !matches!(action, "complete" | "cancel") {
                return Ok(error(
                    404,
                    "unknown_endpoint",
                    "Unknown checkout session endpoint",
                ));
            }
            (id, action)
        } else if tail.is_empty() {
            ("", "create")
        } else {
            (tail.as_ref(), "update")
        };
        let idem = header("idempotency-key");
        let body = if action == "get" {
            Value::Null
        } else {
            if idem.is_empty() {
                return Ok(error(
                    400,
                    "idempotency_key_required",
                    "Idempotency-Key header is required",
                ));
            }
            if idem.len() > 255 {
                return Ok(error(
                    400,
                    "idempotency_key_invalid",
                    "Idempotency-Key is longer than 255 characters",
                ));
            }
            let Some(obj) = crate::doctor::decode_object(&req.body) else {
                return Ok(error(400, "invalid_json", "Expected a JSON body"));
            };
            obj
        };
        let has = |k: &str| p.scopes.iter().any(|s| s == k);
        if !has("payments:pay") && (action == "complete" || !has("payments:read")) {
            return Ok(error(
                403,
                "insufficient_scope",
                "This payment scope is required",
            ));
        }
        let missing = || {
            error(
                404,
                "checkout_session_not_found",
                &format!("No checkout session '{id}'"),
            )
        };
        if action == "get" {
            return Ok(self.owned(p, id).await?.as_ref().map_or_else(missing, ok));
        }
        let scope = hash_arguments(&json!([p.id, action, id]));
        let key = format!("acp:v2:idem:{scope}:{}", component(idem));
        let hash = hash_arguments(&body);
        if let Some(old) = self.store.get(&key).await?
            && old["status"] != "released"
        {
            return replay(&old, &hash);
        }
        let marker = json!({"processing":true,"at":(self.now)(),"requestHash":hash});
        let Some(request) = Lease::claim(self.store.clone(), key.clone(), marker, LEASE).await?
        else {
            if let Some(old) = self.store.get(&key).await?
                && old["status"] != "released"
            {
                return replay(&old, &hash);
            }
            return Ok(busy());
        };
        let mut held = None;
        let work = request.guard(async {
            let mut saved = json!({"requestHash":hash});
            let r = if action == "create" {
                self.create(p, &body, idem, header("request-id")).await?
            } else {
                if self.owned(p, id).await?.is_none() {
                    return Ok(missing());
                }
                held = Lease::claim(
                    self.store.clone(),
                    format!("acp:mutation:{id}"),
                    json!({"active":true}),
                    LEASE,
                )
                .await?;
                let Some(lease) = held.as_ref() else {
                    return Ok(error(
                        409,
                        "payment_in_progress",
                        "Another operation on this checkout is in progress",
                    ));
                };
                lease
                    .guard(async {
                        let Some(mut rec) = self.owned(p, id).await? else {
                            return Ok(missing());
                        };
                        let answer = self.change(g, p, &mut rec, action, &body).await?;
                        saved["revision"] = rec["revision"].clone();
                        Ok(answer)
                    })
                    .await?
            };
            if r.cache {
                saved["body"] = r.body.clone();
                saved["headers"] = r.headers.clone();
                saved["createdAt"] = json!((self.now)());
                saved["status"] = json!(r.status);
                request.commit(saved, self.idempotency_ttl).await?;
            }
            Ok(r)
        });
        let result = AssertUnwindSafe(work)
            .catch_unwind()
            .await
            .unwrap_or_else(|_| {
                eprintln!("agentgate ACP callback panicked for session {id:?}");
                Err("checkout callback panicked".into())
            });
        if let Some(lock) = held {
            lock.release().await
        }
        if !result.as_ref().is_ok_and(|r| r.cache) {
            request.release().await
        }
        result
    }
    pub fn mount(self, g: &mut AgentGateway) -> GatewayResult<Arc<Self>> {
        if self.require_ap2 && self.engine.ap2.is_none() {
            return Err(GatewayError::internal("AP2 verifier required"));
        }
        if self.session_ttl.is_zero() || self.idempotency_ttl.is_zero() || self.format().is_err() {
            return Err(GatewayError::internal("invalid ACP configuration"));
        }
        let this = Arc::new(self);
        for (method, suffix) in [
            (Method::POST, ""),
            (Method::POST, "/*"),
            (Method::GET, "/*"),
        ] {
            let s = this.clone();
            g.route(
                method,
                &format!("{}{suffix}", s.prefix),
                true,
                move |gateway, req, who| {
                    let s = s.clone();
                    async move {
                        let result = if req.method == Method::POST {
                            // A dropped waiter must not interrupt a processor call,
                            // its outcome write or the release of the session lease.
                            tokio::spawn(async move { s.dispatch(&gateway, &req, &who).await })
                                .await
                                .unwrap_or_else(|_| Err("checkout task failed".into()))
                        } else {
                            s.dispatch(&gateway, &req, &who).await
                        };
                        result
                            .unwrap_or_else(|_| {
                                error(500, "processing_error", "Unable to persist checkout")
                            })
                            .respond()
                    }
                },
            )?;
        }
        Ok(this)
    }
}

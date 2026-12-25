use super::{acp::line, engine::field, *};
use crate::state::StoreResult;
use async_trait::async_trait;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use uuid::Uuid;

#[derive(Default)]
struct Ledger {
    tokens: HashMap<String, (String, Option<String>)>,
    orders: HashMap<String, Value>,
}
pub type SandboxAcpSigner = Arc<dyn Fn(Value) -> StoreResult<String> + Send + Sync>;
/// A test merchant. These sandbox tokens and orders only exist in this process.
pub struct SandboxAcpMerchant {
    pub name: String,
    currency: String,
    catalog: HashMap<String, (String, Money)>,
    shipping: u64,
    pub signer: Option<SandboxAcpSigner>,
    ledger: Mutex<Ledger>,
}
impl SandboxAcpMerchant {
    pub fn new(
        catalog: HashMap<String, (String, Money)>,
        currency: &str,
        shipping: Option<Money>,
        token_secret: Option<&str>,
    ) -> StoreResult<Self> {
        if std::env::var("NODE_ENV").is_ok_and(|v| v == "production")
            && token_secret.is_none_or(str::is_empty)
        {
            return Err("sandbox requires an explicit secret in production".into());
        }
        let format = MoneyFormat::new(currency, 2, None)?;
        for m in catalog.values().map(|(_, m)| m).chain(shipping.iter()) {
            m.validate(true, None)?;
            if m.format != format {
                return Err("expected one currency with two decimal places".into());
            }
        }
        Ok(Self {
            name: "AgentGate Sandbox Merchant".into(),
            currency: currency.to_owned(),
            catalog,
            shipping: shipping.map_or(0, |m| m.minor),
            signer: None,
            ledger: Mutex::default(),
        })
    }
    pub fn issue_token(&self, principal: &str, session: Option<&str>) -> StoreResult<String> {
        let id = format!("spt_sbx_{}", Uuid::new_v4().simple());
        self.ledger
            .lock()
            .map_err(|_| "sandbox unavailable")?
            .tokens
            .insert(id.clone(), (principal.into(), session.map(str::to_string)));
        Ok(id)
    }
    fn check(db: &Ledger, t: &AcpTokenInput<'_>) -> StoreResult<()> {
        if t.handler_id == "sandbox_token"
            && db.tokens.get(t.token).is_some_and(|(who, session)| {
                who == t.principal_id && session.as_deref().is_none_or(|id| t.session["id"] == id)
            })
        {
            return Ok(());
        }
        Err("invalid sandbox token".into())
    }
}
#[async_trait]
impl AcpMerchantHost for SandboxAcpMerchant {
    fn name(&self) -> &str {
        &self.name
    }
    fn currency(&self) -> &str {
        &self.currency
    }
    async fn line_items(&self, items: &[AcpItem]) -> StoreResult<Vec<AcpPricedItem>> {
        items
            .iter()
            .map(|i| {
                let (name, price) = self.catalog.get(&i.id).ok_or("unknown product")?;
                Ok(AcpPricedItem {
                    item: i.clone(),
                    name: Some(name.clone()),
                    unit_amount: price.minor,
                })
            })
            .collect()
    }
    async fn totals(&self, items: &[AcpPricedItem]) -> StoreResult<AcpTotals> {
        let subtotal = items
            .iter()
            .try_fold(0u64, |n, l| {
                n.checked_add(l.unit_amount.checked_mul(l.item.quantity)?)
            })
            .ok_or("amount overflow")?;
        Ok(AcpTotals {
            currency: self.currency.clone(),
            subtotal,
            total: subtotal
                .checked_add(self.shipping)
                .ok_or("amount overflow")?,
            shipping: self.shipping,
            discount: 0,
            tax: 0,
        })
    }
    fn handlers(&self) -> Vec<Value> {
        vec![
            json!({"id":"sandbox_token","name":"dev.agentgate.sandbox.token","version":ACP_SNAPSHOT,"spec":"https://agentgate.dev/specs/sandbox-token",
      "requires_delegate_payment":false,"requires_pci_compliance":false,"psp":"agentgate-sandbox","config_schema":"https://agentgate.dev/schemas/sandbox-config.json",
      "instrument_schemas":["https://agentgate.dev/schemas/sandbox-instrument.json"],"config":{"mode":"test"}}),
        ]
    }
    fn fulfillment_options(&self) -> Vec<Value> {
        vec![
            json!({"type":"digital","id":"digital","title":"Digital delivery","totals":[line("fulfillment","Digital delivery",0)]}),
        ]
    }
    async fn sign_checkout(&self, terms: Value) -> StoreResult<Option<String>> {
        self.signer.as_ref().map(|s| s(terms)).transpose()
    }
    async fn validate_token(&self, t: AcpTokenInput<'_>) -> StoreResult<()> {
        let db = self.ledger.lock().map_err(|_| "sandbox unavailable")?;
        Self::check(&db, &t)
    }
    async fn redeem_token(&self, t: AcpTokenInput<'_>) -> StoreResult<String> {
        let mut db = self.ledger.lock().map_err(|_| "sandbox unavailable")?;
        Self::check(&db, &t)?;
        db.tokens.remove(t.token);
        Ok(format!("tok_ref_{}", Uuid::new_v4().simple()))
    }
    async fn create_order(
        &self,
        session: &Value,
        _reference: &str,
        _operation_id: &str,
    ) -> StoreResult<Value> {
        let mut db = self.ledger.lock().map_err(|_| "sandbox unavailable")?;
        if let Some(old) = db
            .orders
            .values()
            .find(|old| old["checkout_session_id"] == session["id"])
        {
            return Ok(old.clone());
        }
        let n = db.orders.len() + 1;
        let id = format!("ord_{n}");
        let mut lines = vec![];
        for item in session["line_items"].as_array().ok_or("no lines")? {
            lines.push(json!({"id":item["id"],"title":item["name"].as_str().unwrap_or_else(||field(item,"id")),
                        "quantity":{"ordered":item["quantity"],"current":item["quantity"]}}));
        }
        let order = json!({"id":id,"checkout_session_id":session["id"],"permalink_url":format!("https://sandbox.example/orders/{id}"),
       "order_number":(1000+n).to_string(),"status":"confirmed","line_items":lines,"totals":session["totals"]});
        db.orders.insert(id, order.clone());
        Ok(order)
    }
    async fn get_order(&self, id: &str) -> StoreResult<Option<Value>> {
        Ok(self
            .ledger
            .lock()
            .map_err(|_| "sandbox unavailable")?
            .orders
            .get(id)
            .cloned())
    }
}

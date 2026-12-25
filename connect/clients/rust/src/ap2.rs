use super::*;
use agentgate_connect::{gateway::Principal, payments::*};
use async_trait::async_trait;
use base64::prelude::*;

struct Provider {
    allowed: bool,
    modes: Vec<String>,
    merchant: String,
}
#[async_trait]
impl MandateVerifier for Provider {
    fn name(&self) -> &str {
        "fixture"
    }
    fn supports(&self, mode: &str) -> bool {
        self.modes.iter().any(|v| v == mode)
    }
    async fn verify_payment_mandate(
        &self,
        claims: &Value,
        hash: &str,
        payee: &Value,
        _: &Money,
    ) -> StoreResult<String> {
        if !self.allowed || claims["transaction_id"] != hash || payee["id"] != self.merchant {
            return Err("declined".into());
        }
        Ok("approved".into())
    }
}

async fn check(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let value = &c["value"];
    let opts = &c["options"];
    let v = value.as_str().unwrap_or("");
    let mut a = Ap2Verifier::new(
        c["merchant"].clone(),
        serde_json::from_value(c["checkoutKeys"].clone())?,
        serde_json::from_value(c["paymentKeys"].clone())?,
    )?;
    if let Some(keys) = c.get("merchantKeys") {
        a.merchant_keys = serde_json::from_value(keys.clone())?;
    }
    let instant = c["clock"].as_i64().ok_or("clock")?;
    a.now = Arc::new(move || instant);
    a.clock_skew_seconds = 0;
    if let Some(der) = c["receiptDer"].as_str() {
        let k = &c["receiptKey"];
        a.receipt_key = Some(Ap2ReceiptKey {
            algorithm: text(k, "alg").into(),
            kid: k["kid"].as_str().map(String::from),
            der: BASE64_URL_SAFE_NO_PAD.decode(der)?,
        });
    }
    if let Some(mode) = c["provider"].as_str() {
        let modes = c
            .get("providerModes")
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()?
            .unwrap_or_else(|| vec!["direct".into(), "delegated".into()]);
        a.credential_provider = Some(Arc::new(Provider {
            allowed: mode == "yes",
            modes,
            merchant: text(&c["merchant"], "id").into(),
        }));
    }
    match text(c, "action") {
        "read" => Ok(json!(read_checkout_total(value)?)),
        "payload" => checkout_payload(value),
        "checkout" => a.verify_checkout_mandate(v, opts),
        "payment" => a.verify_payment_mandate(v, opts).await,
        "issue" => Ok(json!(a.issue_receipt(text(c, "kind"), value)?)),
        "receipt" => a.verify_receipt(
            v,
            opts["keys"].as_array().ok_or("keys")?,
            text(opts, "kind"),
            opts["mandateHash"].as_str(),
        ),
        "engine" => {
            let sim = Arc::new(SandboxMethod::new(vec![]));
            let mut engine = PaymentsEngine::new(store.clone(), vec![sim.clone()]);
            engine.ap2 = Some(Arc::new(a));
            let out = engine
                .pay(
                    &Principal {
                        id: "owner".into(),
                        name: "owner".into(),
                        tenant: None,
                        scopes: vec![],
                        anonymous: false,
                    },
                    value,
                )
                .await?;
            Ok(json!({"result":out["result"],"captures":sim.captures()}))
        }
        _ => Err("unknown action".into()),
    }
}
pub async fn run(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    Ok(check(store, c)
        .await
        .unwrap_or_else(|_| json!({"refused":true})))
}

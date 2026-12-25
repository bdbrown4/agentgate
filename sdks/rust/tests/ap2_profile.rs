//! Local issuer, merchant and holder keys are generated for each test.
//! All signatures use maintained library implementations.
use agentgate_connect::{
    gateway::Principal,
    payments::*,
    state::{MemoryStore, StoreResult},
};
use base64::prelude::*;
use ed25519_dalek::{Signer, SigningKey, pkcs8::EncodePrivateKey};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;

const NOW: i64 = 1_750_000_000;
fn digest(raw: &str) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(raw.as_bytes()))
}
fn seller() -> Value {
    json!({"id":"merchant","name":"Café","website":"https://merchant.example"})
}
fn unit() -> Value {
    json!({"minor":100,"format":{"code":"JPY","decimals":0}})
}
fn cart() -> Value {
    json!({"merchant":seller(),"currency":"JPY","items":[
    {"id":"tea","quantity":1,"unit":unit()},
    {"id":"bread","quantity":1,"unit":unit()}]})
}
fn expected() -> Value {
    json!({"merchantId":"merchant","total":{"minor":200.0,"format":{"code":"JPY","decimals":0}}})
}
struct Key(SigningKey);
impl Key {
    fn new() -> Self {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).unwrap();
        Self(SigningKey::from_bytes(&bytes))
    }
    fn public(&self) -> Value {
        json!({"kty":"OKP","crv":"Ed25519","x":BASE64_URL_SAFE_NO_PAD.encode(self.0.verifying_key().as_bytes()),"kid":"fixture","alg":"EdDSA"})
    }
    fn sign(&self, mut value: Value, typ: &str) -> String {
        value["iat"] = json!(NOW);
        value["exp"] = json!(NOW + 600);
        let a = BASE64_URL_SAFE_NO_PAD
            .encode(json!({"alg":"EdDSA","typ":typ,"kid":"fixture"}).to_string());
        let b = BASE64_URL_SAFE_NO_PAD.encode(value.to_string());
        let signing = format!("{a}.{b}");
        let sig = self.0.sign(signing.as_bytes());
        format!(
            "{signing}.{}",
            BASE64_URL_SAFE_NO_PAD.encode(sig.to_bytes())
        )
    }
    fn sd(&self, claims: Value) -> String {
        format!("{}~", self.sign(claims, "dc+sd-jwt"))
    }
    fn bound(&self, doc: &str, aud: &str) -> String {
        format!(
            "{doc}{}",
            self.sign(
                json!({"nonce":"fixture","aud":aud,"sd_hash":digest(doc)}),
                "kb+jwt"
            )
        )
    }
}
struct Party {
    wallet: Key,
    merchant: Key,
    holder: Key,
    verifier: Ap2Verifier,
}
impl Party {
    fn new() -> StoreResult<Self> {
        let (wallet, merchant, holder) = (Key::new(), Key::new(), Key::new());
        let mut verifier = Ap2Verifier::new(seller(), vec![wallet.public()], None)?
            .with_merchant_keys(vec![merchant.public()]);
        verifier.now = Arc::new(|| NOW * 1000);
        verifier.clock_skew_seconds = 0;
        verifier.receipt_key = Some(Ap2ReceiptKey {
            algorithm: "EdDSA".into(),
            kid: Some("fixture".into()),
            der: merchant.0.to_pkcs8_der()?.as_bytes().to_vec(),
        });
        Ok(Self {
            wallet,
            merchant,
            holder,
            verifier,
        })
    }
    fn checkout(&self, shop: &Key) -> StoreResult<(Value, Value)> {
        let jwt = shop.sign(checkout_payload(&cart())?, "JWT");
        Ok((
            json!({"vct":AP2_CHECKOUT_CLOSED,"checkout_jwt":jwt,"checkout_hash":digest(&jwt)}),
            json!({"checkoutJwt":jwt,"expected":expected()}),
        ))
    }
    fn payment(&self) -> (Value, Value) {
        (
            json!({"vct":AP2_PAYMENT_CLOSED,"transaction_id":"checkout","payment_amount":{"currency":"JPY","amount":200.0},"payee":seller()}),
            json!({"checkoutHash":"checkout","amount":expected()["total"],"payee":seller()}),
        )
    }
    fn open(&self, kind: &str, limits: Value) -> Value {
        json!({"vct":kind,"cnf":{"jwk":self.holder.public()},"constraints":limits})
    }
    fn delegated(
        &self,
        mut closed: Value,
        mut opts: Value,
        open: &str,
        aud: &str,
    ) -> (String, Value) {
        closed["sd_hash"] = digest(open).into();
        opts["openMandates"] = json!([open]);
        (self.holder.bound(&self.holder.sd(closed), aud), opts)
    }
}

#[test]
fn issuer_roles_signature_lengths_and_distinct_checkouts() -> StoreResult<()> {
    let t = Party::new()?;
    let (doc, opts) = t.checkout(&t.merchant)?;
    assert_ne!(
        opts["checkoutJwt"],
        t.checkout(&t.merchant)?.1["checkoutJwt"]
    );
    let verified = t
        .verifier
        .verify_checkout_mandate(&t.wallet.sd(doc.clone()), &opts)?;
    assert_eq!(verified["checkout"]["currency"], "JPY");
    assert!(
        t.verifier
            .verify_checkout_mandate(&Key::new().sd(doc.clone()), &opts)
            .is_err()
    );
    let (wrong, terms) = t.checkout(&t.wallet)?;
    assert!(
        t.verifier
            .verify_checkout_mandate(&t.wallet.sd(wrong), &terms)
            .is_err()
    );
    let mut with_holder = doc.clone();
    with_holder["cnf"] = json!({"jwk":{"crv":"Ed25519","kty":"OKP","x":"AQ"}});
    let bound = t.holder.bound(&t.wallet.sd(with_holder), "merchant");
    assert!(t.verifier.verify_checkout_mandate(&bound, &opts).is_err());
    let mut v = t.verifier;
    v.merchant_keys.clear();
    assert!(v.verify_checkout_mandate(&t.wallet.sd(doc), &opts).is_err());
    Ok(())
}

#[test]
fn strict_basket_match_is_independent_of_alternative_order() -> StoreResult<()> {
    let t = Party::new()?;
    let (doc, opts) = t.checkout(&t.merchant)?;
    let bread = json!({"acceptable_items":[{"id":"bread"}]});
    let either = json!({"acceptable_items":[{"id":"bread"},{"id":"tea"}]});
    for (items, ok) in [
        (json!([bread, either]), true),
        (json!([either, bread]), true),
        (json!([bread]), false),
        (json!([bread, bread]), false),
    ] {
        let open = t.wallet.sd(t.open(
            AP2_CHECKOUT_OPEN,
            json!([{"type":"checkout.line_items","items":items}]),
        ));
        let (proof, o) = t.delegated(doc.clone(), opts.clone(), &open, "merchant");
        let result = t.verifier.verify_checkout_mandate(&proof, &o);
        assert_eq!(result.is_ok(), ok, "{result:?}");
        if let Ok(result) = result {
            assert_eq!(result["openCheckoutHashes"], json!([digest(&open)]));
        }
    }
    Ok(())
}
#[tokio::test]
async fn verify_every_open_field_parent_and_signer() -> StoreResult<()> {
    let t = Party::new()?;
    let (doc, opts) = t.payment();
    let open = t.open(AP2_PAYMENT_OPEN, json!([]));
    let signed = t.wallet.sd(open.clone());
    let (proof, o) = t.delegated(doc.clone(), opts.clone(), &signed, "credential-provider");
    let v = t.verifier.verify_payment_mandate(&proof, &o).await?;
    assert_eq!(
        v["openClaimHashes"],
        json!([digest(signed.trim_end_matches('~'))])
    );
    let mut changed = doc.clone();
    changed["sd_hash"] = digest(&signed).into();
    let wrong = t
        .holder
        .bound(&t.wallet.sd(changed.clone()), "credential-provider");
    assert!(t.verifier.verify_payment_mandate(&wrong, &o).await.is_err());
    changed["sd_hash"] = digest("another").into();
    let wrong = t.holder.bound(&t.holder.sd(changed), "credential-provider");
    assert!(t.verifier.verify_payment_mandate(&wrong, &o).await.is_err());
    for (key, value) in [
        ("payee", json!({"id":"other"})),
        ("payment_amount", json!({"currency":"JPY","amount":300})),
        ("pisp", json!("fixed")),
        ("payment_instrument", json!("one")),
        ("execution_date", json!("2022-01-01")),
    ] {
        let mut parent = open.clone();
        parent[key] = value;
        let (proof, o) = t.delegated(
            doc.clone(),
            opts.clone(),
            &t.wallet.sd(parent),
            "credential-provider",
        );
        assert!(
            t.verifier.verify_payment_mandate(&proof, &o).await.is_err(),
            "{key}"
        );
    }
    let mut parent = open.clone();
    parent["payment_amount"] = json!({"currency":"JPY","amount":200});
    let (proof, o) = t.delegated(
        doc.clone(),
        opts.clone(),
        &t.wallet.sd(parent),
        "credential-provider",
    );
    t.verifier.verify_payment_mandate(&proof, &o).await?;
    Ok(())
}
#[tokio::test]
async fn hidden_constraints_vs_allowed_alternatives_and_bound_time() -> StoreResult<()> {
    let t = Party::new()?;
    let (doc, opts) = t.payment();
    let slot = digest("unused alternative");
    let mut parent = t.open(
        AP2_PAYMENT_OPEN,
        json!([{"type":"payment.allowed_payees","allowed":[seller(),{"...":slot}]}]),
    );
    let (proof, o) = t.delegated(
        doc.clone(),
        opts.clone(),
        &t.wallet.sd(parent.clone()),
        "credential-provider",
    );
    t.verifier.verify_payment_mandate(&proof, &o).await?;
    parent["_sd"] = json!([digest("unresolved constraint")]);
    let (proof, o) = t.delegated(
        doc.clone(),
        opts.clone(),
        &t.wallet.sd(parent),
        "credential-provider",
    );
    assert!(t.verifier.verify_payment_mandate(&proof, &o).await.is_err());
    let mut protected = doc.clone();
    protected["_sd"] = json!([slot]);
    assert!(
        t.verifier
            .verify_payment_mandate(&t.wallet.sd(protected), &opts)
            .await
            .is_err()
    );
    let mut bound = doc.clone();
    bound["cnf"] = json!({"jwk":t.holder.public()});
    let encoded = BASE64_URL_SAFE_NO_PAD.encode(json!(["salt", "nbf", NOW + 100]).to_string());
    bound["_sd"] = json!([digest(&encoded)]);
    let text = t.holder.bound(
        &format!("{}{encoded}~", t.wallet.sd(bound)),
        "credential-provider",
    );
    assert!(
        t.verifier
            .verify_payment_mandate(&text, &opts)
            .await
            .is_err()
    );
    let mut wrong = doc.clone();
    wrong["aud"] = json!("somebody-else");
    wrong["cnf"] = json!({"jwk":t.holder.public()});
    let proof = t.holder.bound(&t.wallet.sd(wrong), "credential-provider");
    assert!(
        t.verifier
            .verify_payment_mandate(&proof, &opts)
            .await
            .is_err()
    );
    Ok(())
}
#[tokio::test]
async fn verify_reference_date_precision_nonce_and_party() -> StoreResult<()> {
    let t = Party::new()?;
    let (doc, mut opts) = t.payment();
    opts["openCheckoutHashes"] = json!(["open-hash"]);
    for (limit, ok) in [
        (
            json!({"type":"payment.reference","conditional_transaction_id":"open-hash"}),
            true,
        ),
        (
            json!({"type":"payment.reference","conditional_transaction_id":"checkout"}),
            false,
        ),
        (
            json!({"type":"payment.execution_date","not_after":"2000-01-01"}),
            false,
        ),
        (
            json!({"type":"payment.allowed_payees","allowed":[{"name":"Café","website":"https://other.example"}]}),
            false,
        ),
    ] {
        let open = t.wallet.sd(t.open(AP2_PAYMENT_OPEN, json!([limit])));
        let (p, o) = t.delegated(doc.clone(), opts.clone(), &open, "credential-provider");
        assert_eq!(t.verifier.verify_payment_mandate(&p, &o).await.is_ok(), ok);
    }
    for (date, ok) in [
        ("2020-02-29", true),
        ("2023-02-29", false),
        ("2020-01-01T23:45:56.123-07:00", true),
        ("2020-01-01T01:02:03", false),
        ("2040-01-01", false),
        ("0000-01-01", false),
    ] {
        let mut msg = doc.clone();
        msg["execution_date"] = date.into();
        assert_eq!(
            t.verifier
                .verify_payment_mandate(&t.wallet.sd(msg), &opts)
                .await
                .is_ok(),
            ok,
            "{date}"
        );
    }
    opts["nonce"] = Value::Null;
    assert!(
        t.verifier
            .verify_payment_mandate(&t.wallet.sd(doc), &opts)
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn one_open_authority_is_consumed_once_across_distinct_checkouts() -> StoreResult<()> {
    for decline in [false, true] {
        let t = Party::new()?;
        let open = t.wallet.sd(t.open(AP2_CHECKOUT_OPEN, json!([])));
        let mut method = SandboxMethod::new(if decline {
            vec!["fail-before".into()]
        } else {
            vec![]
        });
        method.allow_in_production = true;
        let method = Arc::new(method);
        let mut engine = PaymentsEngine::new(Arc::new(MemoryStore::new()), vec![method.clone()]);
        let mut requests = vec![];
        for i in 0..2 {
            let (closed, opts) = t.checkout(&t.merchant)?;
            let (payment, _) = t.payment();
            let mut pay = payment;
            pay["transaction_id"] = closed["checkout_hash"].clone();
            let (proof, _) = t.delegated(closed, opts.clone(), &open, "merchant");
            requests.push(json!({"merchant":"Café","action":"checkout:pay","tool":"pay","idempotencyKey":format!("unit-{i}"),
                "total":expected()["total"],"items":cart()["items"],"mandates":{"checkout":proof,"payment":t.wallet.sd(pay),
                "checkoutJwt":opts["checkoutJwt"],"openCheckout":[open]}}));
        }
        engine.ap2 = Some(Arc::new(t.verifier));
        let p = Principal::guest("test");
        let first = engine.pay(&p, &requests[0]).await?;
        let second = engine.pay(&p, &requests[1]).await?;
        assert_eq!(
            first["result"],
            if decline { "failed" } else { "paid" },
            "{first}"
        );
        assert_eq!(
            second["result"],
            if decline { "paid" } else { "declined" },
            "{second}"
        );
        assert_eq!(method.captures(), 1);
    }
    Ok(())
}

//! Receipt recovery and payment-proof claims. Never hold an unbounded
//! preflight lock, and never erase a claim after an ambiguous processor reply.
use super::*;
use tokio::time::{Instant, sleep};

const PREPARATION: Duration = Duration::from_secs(10);

fn waiting(receipt: Option<&Value>) -> Failure {
    Box::new(MppError {
        code: "in_progress",
        receipt: receipt.cloned(),
    })
}

impl Mpp {
    /// Bind preparation to a unique owner. The short-lived marker only
    /// represents work before the provider call and can safely expire.
    async fn prepare(
        &self,
        used: &str,
        payload: &str,
        proof: &str,
        current: Option<&Value>,
    ) -> StoreResult<bool> {
        let claim = json!({"proof":proof,"owner":Uuid::new_v4().to_string(),"status":"preparing"});
        let started = Instant::now();
        let acquired = match current {
            Some(old) if old["status"] == "released" => {
                self.store
                    .compare_and_set(used, old, claim.clone(), Some(PREPARATION))
                    .await
            }
            Some(_) => return Ok(false),
            None => self.store.add(used, claim.clone(), Some(PREPARATION)).await,
        };
        let acquired = match acquired {
            Ok(ok) => ok,
            Err(_) => self.store.get(used).await?.as_ref() == Some(&claim),
        };
        if !acquired {
            return Ok(false);
        }
        let armed = async {
            // A delayed claimant must not replace a newer worker's proof.
            let previous = self.store.get(payload).await?;
            if self.store.get(used).await?.as_ref() != Some(&claim) {
                return Ok(false);
            }
            let encoded = json!(proof);
            let written = if let Some(ref prior) = previous {
                if prior != &encoded && prior["status"] != "released" {
                    return Ok(false);
                }
                self.store
                    .compare_and_set(payload, prior, encoded.clone(), self.retention())
                    .await?
            } else {
                self.store
                    .add(payload, encoded.clone(), self.retention())
                    .await?
            };
            if !written || started.elapsed() >= PREPARATION {
                return Ok(false);
            }
            // A store can report failure after a successful CAS. Read back
            // only within our preparation lease, never take over a late owner.
            match self
                .store
                .compare_and_set(used, &claim, encoded.clone(), self.retention())
                .await
            {
                Ok(ok) => Ok(ok),
                Err(_) => Ok(self.store.get(used).await?.as_ref() == Some(&encoded)
                    && started.elapsed() < PREPARATION),
            }
        }
        .await;
        if !matches!(armed, Ok(true)) {
            self.release(used, &claim).await;
        }
        armed
    }

    async fn release(&self, used: &str, prior: &Value) {
        // Only release our own proof and only before dispatch or on a
        // definitive refusal. A new request can immediately take this marker.
        for _ in 0..3 {
            if self
                .store
                .compare_and_set(used, prior, json!({"status":"released"}), Some(PREPARATION))
                .await
                .is_ok()
            {
                break;
            }
        }
    }

    async fn save_acceptance(&self, c: &Value, proof: &str, receipt: &Value) -> StoreResult<Value> {
        let key = format!("mpp:accepted:{}", field(c, "id"));
        let mut saved = false;
        for attempt in 0..4 {
            if attempt != 0 {
                sleep(Duration::from_millis(10 << attempt)).await;
            }
            if !saved {
                saved = self
                    .store
                    .set(&key, receipt.clone(), self.retention())
                    .await
                    .is_ok();
                if !saved {
                    continue;
                }
            }
            match self.begin(c, receipt).await {
                Ok(Some(v)) => return Ok(v),
                Ok(None) => {
                    return self.recover(c, proof).await.map_err(|e| {
                        if e.downcast_ref::<MppError>()
                            .is_some_and(|v| v.receipt.is_some())
                        {
                            e
                        } else {
                            waiting(Some(receipt))
                        }
                    });
                }
                Err(_) => continue,
            }
        }
        Err(waiting(Some(receipt)))
    }

    pub(super) async fn accept(
        &self,
        c: &Value,
        payload: &Value,
        expires: i64,
    ) -> StoreResult<Value> {
        let id = field(c, "id");
        let proof = digest(&jcs(payload));
        let used = format!("mpp:used:{id}");
        let payload_key = format!("mpp:payload:{id}");
        let retry = format!("mpp:retry:{id}");
        let current = self.store.get(&used).await?;
        if current
            .as_ref()
            .and_then(Value::as_str)
            .is_some_and(|v| !same(v, &proof))
        {
            return Err(rejected("verification_failed"));
        }
        // An expiry admits no new payment. A matching proof for a previously
        // accepted payment can still retrieve the receipt and finish delivery.
        if self.outcome(id).await?.is_some()
            || self
                .store
                .get(&format!("mpp:accepted:{id}"))
                .await?
                .is_some()
        {
            return self.recover(c, &proof).await;
        }
        let processor = self.method(field(c, "method"))?;
        if current.as_ref().is_some_and(Value::is_string) {
            // The previous provider call may have charged. Only an explicitly
            // idempotent provider and the identical proof can resume verification.
            if expires < (self.now)()
                || !processor.idempotent()
                || self.store.get(&payload_key).await?.as_ref() != Some(&json!(proof))
                || !self
                    .store
                    .compare_and_set(&retry, &json!(proof), json!(false), self.retention())
                    .await?
            {
                return Err(waiting(None));
            }
        } else {
            if expires < (self.now)() {
                return Err(rejected("expired"));
            }
            if !self
                .prepare(&used, &payload_key, &proof, current.as_ref())
                .await
                .map_err(|_| waiting(None))?
            {
                return Err(waiting(None));
            }
            if expires < (self.now)() {
                self.release(&used, &json!(proof)).await;
                return Err(rejected("expired"));
            }
        }
        let response = AssertUnwindSafe(async { processor.verify(c, payload).await })
            .catch_unwind()
            .await;
        let reference = match response {
            Ok(Ok(v)) if !v.trim().is_empty() => v,
            Ok(Err(e))
                if e.downcast_ref::<MppError>()
                    .is_some_and(|e| e.code == "verification_failed" && e.receipt.is_none()) =>
            {
                // A rejected proof may be corrected. Retire its payload first.
                // No stale claimant can then replace a different active proof.
                let tombstone = json!({"status":"released","owner":Uuid::new_v4().to_string()});
                for _ in 0..3 {
                    if self
                        .store
                        .compare_and_set(
                            &payload_key,
                            &json!(proof),
                            tombstone.clone(),
                            self.retention(),
                        )
                        .await
                        .unwrap_or(false)
                        || self.store.get(&payload_key).await.ok().flatten().as_ref()
                            == Some(&tombstone)
                    {
                        self.release(&used, &json!(proof)).await;
                        break;
                    }
                }
                return Err(rejected("verification_failed"));
            }
            _ => {
                if processor.idempotent() {
                    let _ = self.store.set(&retry, json!(proof), self.retention()).await;
                }
                return Err(waiting(None));
            }
        };
        let receipt = json!({"status":"success","method":c["method"],"timestamp":stamp((self.now)())?,"reference":reference});
        self.save_acceptance(c, &proof, &receipt).await
    }
}

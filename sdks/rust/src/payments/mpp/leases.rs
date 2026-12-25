use super::*;
use tokio::time::{Instant, sleep};

fn with_receipt(code: &'static str, row: &Value) -> Failure {
    Box::new(MppError {
        code,
        receipt: Some(row["receipt"].clone()),
    })
}
fn owns(v: &Value, row: &Value) -> bool {
    !field(v, "claim").is_empty()
        && row["status"] == "pending"
        && row["claim"]["token"] == v["claim"]
}

impl Mpp {
    pub async fn outcome(&self, id: &str) -> StoreResult<Option<Value>> {
        self.store.get(&format!("mpp:outcome:{id}")).await
    }
    pub(super) async fn begin(&self, c: &Value, receipt: &Value) -> StoreResult<Option<Value>> {
        let id = field(c, "id");
        let token = Uuid::new_v4().to_string();
        let marker = json!({"token":token,"at":(self.now)()});
        let row = json!({"status":"pending","delivered":{},"receipt":receipt,"claim":marker});
        let key = format!("mpp:outcome:{id}");
        match self.store.add(&key, row.clone(), self.retention()).await {
            Ok(true) => (),
            Ok(false) => return Ok(None),
            Err(e) => {
                if self.store.get(&key).await?.as_ref() != Some(&row) {
                    return Err(e);
                }
            }
        }
        // If the marker is delayed, the outcome carries the initial lease.
        let _ = self
            .store
            .add(&format!("mpp:claim:{id}"), marker, self.retention())
            .await;
        Ok(Some(json!({"challenge":c,"receipt":receipt,"claim":token})))
    }
    pub(super) async fn recover(&self, c: &Value, proof: &str) -> StoreResult<Value> {
        let id = field(c, "id");
        let presented = self
            .store
            .get(&format!("mpp:payload:{id}"))
            .await?
            .ok_or_else(|| rejected("in_progress"))?;
        if !presented.as_str().is_some_and(|s| same(s, proof)) {
            return Err(rejected("verification_failed"));
        }
        let mut row = self.outcome(id).await?;
        if row.is_none()
            && let Some(receipt) = self.store.get(&format!("mpp:accepted:{id}")).await?
        {
            if let Some(mut v) = self.begin(c, &receipt).await? {
                v["recovered"] = json!(true);
                return Ok(v);
            }
            row = self.outcome(id).await?;
        }
        let row = row.ok_or_else(|| rejected("in_progress"))?;
        let mut result = json!({"challenge":c,"receipt":row["receipt"],"recovered":true});
        match field(&row, "status") {
            "refund-review" => return Err(with_receipt("verification_failed", &row)),
            "" | "delivered" => return Ok(result),
            _ => (),
        }
        let token = self
            .take_claim(id, &row)
            .await
            .ok()
            .flatten()
            .ok_or_else(|| with_receipt("in_progress", &row))?;
        result["claim"] = json!(token);
        Ok(result)
    }
    async fn mark(&self, key: &str, held: Option<&Value>, mine: Value) -> StoreResult<bool> {
        if let Some(prior) = held {
            self.store
                .compare_and_set(key, prior, mine, self.retention())
                .await
        } else {
            self.store.add(key, mine, self.retention()).await
        }
    }
    async fn take_claim(&self, id: &str, row: &Value) -> StoreResult<Option<String>> {
        let key = format!("mpp:claim:{id}");
        let held = self.store.get(&key).await?;
        let at = held
            .as_ref()
            .and_then(|v| v["at"].as_i64())
            .unwrap_or(0)
            .max(
                row["claim"]["at"]
                    .as_i64()
                    .or_else(|| row["at"].as_i64())
                    .unwrap_or(0),
            );
        if (self.now)().saturating_sub(at) < self.lease.as_millis() as i64
            && (row["status"] == "pending"
                || held
                    .as_ref()
                    .is_some_and(|v| v["token"] != row["claim"]["token"]))
        {
            return Ok(None);
        }
        // The owner may have renewed since the record read. Take the marker first.
        let token = Uuid::new_v4().to_string();
        let mine = json!({"token":token,"at":(self.now)()});
        if !self.mark(&key, held.as_ref(), mine.clone()).await? {
            return Ok(None);
        }
        let next = json!({"status":"pending","delivered":{},"receipt":row["receipt"],"claim":mine});
        if self
            .store
            .compare_and_set(
                &format!("mpp:outcome:{id}"),
                row,
                next.clone(),
                self.retention(),
            )
            .await
            .unwrap_or(false)
            || self.outcome(id).await?.as_ref() == Some(&next)
        {
            return Ok(Some(token));
        }
        if let Some(held) = held {
            let _ = self
                .store
                .compare_and_set(&key, &mine, held, self.retention())
                .await;
        }
        Ok(None)
    }

    /// Renew an active delivery. Return false when another worker owns it.
    pub async fn renew(&self, v: &Value) -> StoreResult<bool> {
        let id = field(&v["challenge"], "id");
        let Some(row) = self.outcome(id).await?.filter(|row| owns(v, row)) else {
            return Ok(false);
        };
        let key = format!("mpp:claim:{id}");
        let held = self.store.get(&key).await?;
        if held
            .as_ref()
            .is_some_and(|prior| prior["token"] != v["claim"])
        {
            return Ok(false);
        }
        if !self
            .mark(
                &key,
                held.as_ref(),
                json!({"token":v["claim"],"at":(self.now)()}),
            )
            .await?
        {
            return Ok(false);
        }
        // A long delivery must keep its proof, receipt and outcome until it
        // can commit. CAS the same values to prolong TTL without rolling back
        // a concurrent delivery or ownership transition.
        if !self
            .store
            .compare_and_set(
                &format!("mpp:outcome:{id}"),
                &row,
                row.clone(),
                self.retention(),
            )
            .await?
        {
            return Ok(false);
        }
        for kind in ["used", "payload", "accepted"] {
            let key = format!("mpp:{kind}:{id}");
            if let Some(prior) = self.store.get(&key).await? {
                let _ = self
                    .store
                    .compare_and_set(&key, &prior, prior.clone(), self.retention())
                    .await?;
            }
        }
        Ok(true)
    }
    async fn finish(&self, v: &Value, status: &str, data: &Value) -> StoreResult<bool> {
        let id = field(&v["challenge"], "id");
        let deadline = Instant::now() + self.lease.max(Duration::from_secs(1));
        loop {
            let written = async {
                let Some(row) = self.outcome(id).await? else {
                    return Ok(None);
                };
                if !owns(v, &row) {
                    return Ok(None);
                }
                let mut next = json!({"status":status,"receipt":row["receipt"],"delivered":data});
                if status != "delivered" {
                    next["error"] = json!("delivery_failed");
                    next["claim"] = row["claim"].clone()
                }
                self.store
                    .compare_and_set(&format!("mpp:outcome:{id}"), &row, next, self.retention())
                    .await
                    .map(Some)
            }
            .await;
            match written {
                Ok(None) => return Ok(false),
                Ok(Some(true)) => return Ok(true),
                other if Instant::now() >= deadline => return other.map(|_| false),
                _ => sleep(Duration::from_millis(10)).await,
            }
        }
    }
    pub async fn record(&self, v: &Value, delivered: &Value) -> StoreResult<bool> {
        self.finish(v, "delivered", delivered).await
    }
    pub async fn fail(&self, v: &Value, status: &str) -> StoreResult<bool> {
        if !matches!(status, "failed" | "refund-review") {
            return Err(malformed());
        }
        self.finish(v, status, &json!({})).await
    }
}

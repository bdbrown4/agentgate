//! Idempotent operation claims and explicit resolution of uncertain effects.
use crate::{
    gateway::Principal,
    state::{SharedStore, StoreResult},
};
use serde_json::{Value, json};

use std::{
    fmt,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

pub const DOWNGRADE_FENCE: &str = "agentgate:downgrade-fence";

pub fn stable_stringify(value: &Value) -> String {
    crate::doctor::baseline::canonical(value, "data")
}
pub fn hash_arguments(args: &Value) -> String {
    crate::gateway::digest(&crate::doctor::baseline::argument_json(args))
}

#[derive(Debug, PartialEq, Eq)]
pub enum OperationError {
    Conflict,
    Ownership,
    Transition,
    Unknown,
}
impl fmt::Display for OperationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Conflict => "operation has different tool, arguments or principal",
            Self::Ownership => "operation belongs to another principal",
            Self::Transition => "invalid operation transition",
            Self::Unknown => "unknown operation",
        })
    }
}
impl std::error::Error for OperationError {}

pub struct BeginOperationInput<'a> {
    pub id: Option<&'a str>,
    pub tool: &'a str,
    pub args: &'a Value,
    pub principal: &'a Principal,
    pub upstream_idempotent: bool,
}

#[derive(Debug, serde::Serialize)]
pub struct BeginOperationResult {
    pub record: Value,
    pub created: bool,
}
#[derive(Debug, serde::Serialize)]
pub struct RetryOutcome {
    pub record: Value,
    pub allowed: bool,
    pub reason: String,
}

/// Use a caller for user-initiated reads, retries and cancellations. None
/// explicitly represents trusted host code.
#[derive(Clone)]
pub struct OperationJournal {
    pub store: SharedStore,
    pub prefix: String,
    pub admin_scope: String,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}
impl OperationJournal {
    pub fn new(store: SharedStore) -> Self {
        Self {
            store,
            prefix: "operations:".into(),
            admin_scope: "operations:admin".into(),
            now: Arc::new(|| {
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as i64
            }),
        }
    }
    fn stamp(&self) -> StoreResult<String> {
        Ok(chrono::DateTime::from_timestamp_millis((self.now)())
            .ok_or("invalid clock")?
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
    }
    fn key(&self, id: &str) -> String {
        format!("{}op:{id}", self.prefix)
    }
    fn may(&self, row: &Value, caller: Option<&Principal>) -> bool {
        caller.is_none_or(|p| row["principalId"] == p.id || p.scopes.contains(&self.admin_scope))
    }
    async fn read(&self, id: &str) -> StoreResult<Option<Value>> {
        let key = self.key(id);
        if let Some(row) = self.store.get(&key).await? {
            return Ok(Some(row));
        }
        let Some(old) = self.store.get(&format!("{}{id}", self.prefix)).await? else {
            return Ok(None);
        };
        if old["id"] != id || !old["status"].is_string() {
            return Ok(None);
        }
        if self.store.add(&key, old.clone(), None).await? {
            return Ok(Some(old));
        }
        self.store.get(&key).await
    }
    pub async fn fence_legacy_id(&self, id: &str) -> StoreResult<()> {
        let now = self.stamp()?;
        self.store.add(&format!("{}{id}",self.prefix),json!({
  "id":DOWNGRADE_FENCE,"tool":DOWNGRADE_FENCE,"argsHash":DOWNGRADE_FENCE,"principalId":DOWNGRADE_FENCE,
  "status":"failed","attempt":0,"upstreamIdempotent":false,"createdAt":now,"updatedAt":now,
  "error":"Reserved by a newer AgentGate: this operation exists in a form 2.0.1 cannot read. Do not run it again on 2.0.1."
  }),None).await?;
        Ok(())
    }
    pub async fn get(&self, id: &str, caller: Option<&Principal>) -> StoreResult<Option<Value>> {
        Ok(self.read(id).await?.filter(|row| self.may(row, caller)))
    }
    pub async fn status(
        &self,
        id: &str,
        caller: Option<&Principal>,
    ) -> StoreResult<Option<String>> {
        Ok(self
            .get(id, caller)
            .await?
            .and_then(|r| r["status"].as_str().map(String::from)))
    }
    pub async fn begin(&self, input: BeginOperationInput<'_>) -> StoreResult<BeginOperationResult> {
        let id = input
            .id
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let hash = hash_arguments(input.args);
        for _ in 0..5 {
            if let Some(record) = self.read(&id).await? {
                if record["tool"] != input.tool
                    || record["argsHash"] != hash
                    || record["principalId"] != input.principal.id
                {
                    return Err(OperationError::Conflict.into());
                }
                return Ok(BeginOperationResult {
                    record,
                    created: false,
                });
            }
            let at = self.stamp()?;
            let record = json!({"id":id,"tool":input.tool,"principalId":input.principal.id,"argsHash":hash,
       "status":"pending","attempt":1,"upstreamIdempotent":input.upstream_idempotent,"createdAt":at,"updatedAt":at});
            if self.store.add(&self.key(&id), record.clone(), None).await? {
                return Ok(BeginOperationResult {
                    record,
                    created: true,
                });
            }
        }
        Err(OperationError::Conflict.into())
    }
    async fn change(
        &self,
        id: &str,
        caller: Option<&Principal>,
        from: &[&str],
        to: &str,
        patch: Value,
    ) -> StoreResult<Value> {
        for _ in 0..5 {
            let current = self.read(id).await?.ok_or(OperationError::Unknown)?;
            if !self.may(&current, caller) {
                return Err(OperationError::Ownership.into());
            }
            let s = current["status"]
                .as_str()
                .ok_or(OperationError::Transition)?;
            if !from.contains(&s)
                || to == "unknown" && s == "cancelled" && current["cancelledFrom"] != "running"
            {
                return Err(OperationError::Transition.into());
            }
            let mut next = current.clone();
            next["updatedAt"] = self.stamp()?.into();
            next["status"] = to.into();
            if to == "succeeded" && s == "cancelled" {
                next["lateOutcome"] = true.into()
            }
            if to == "running" {
                next["claimToken"] = uuid::Uuid::new_v4().to_string().into();
            }
            if to == "cancelled" && s == "running" {
                next["cancelledFrom"] = "running".into();
            } else if let Some(map) = next.as_object_mut() {
                map.remove("cancelledFrom");
            }
            if to != "running" {
                next.as_object_mut()
                    .ok_or(OperationError::Transition)?
                    .remove("claimToken");
            }
            if to == "pending" {
                next["attempt"] = current["attempt"]
                    .as_u64()
                    .and_then(|n| n.checked_add(1))
                    .ok_or("invalid attempt")?
                    .into()
            }
            if let Some(fields) = patch.as_object() {
                for (k, v) in fields {
                    if !v.is_null() {
                        next[k] = v.clone()
                    }
                }
            }
            let changed = self
                .store
                .compare_and_set(&self.key(id), &current, next.clone(), None)
                .await;
            if matches!(changed, Ok(true)) {
                return Ok(next);
            }
            // A transport can lose a successful CAS reply. Only return a
            // claim owned by this exact attempt, never the other winner's.
            if to == "running"
                && self.read(id).await?.is_some_and(|row| {
                    row["status"] == "running" && row["claimToken"] == next["claimToken"]
                })
            {
                return Ok(next);
            }
            changed?;
        }
        Err(OperationError::Transition.into())
    }
    pub async fn start(&self, id: &str) -> StoreResult<Value> {
        self.change(id, None, &["pending"], "running", Value::Null)
            .await
    }
    /// Complete only the specific payment attempt that was dispatched. A
    /// concurrent cancellation cannot erase its late provider outcome.
    pub(crate) async fn finish_payment(
        &self,
        claim: &Value,
        status: &str,
        detail: Option<&str>,
    ) -> StoreResult<()> {
        let id = claim["id"].as_str().ok_or(OperationError::Transition)?;
        let current = self.read(id).await?.ok_or(OperationError::Unknown)?;
        if current["attempt"] != claim["attempt"]
            || current["principalId"] != claim["principalId"]
            || current["argsHash"] != claim["argsHash"]
        {
            return Err(OperationError::Transition.into());
        }
        if current["status"] == status {
            return Ok(());
        }
        let cancelled = current["status"] == "cancelled" && current["cancelledFrom"] == "running";
        if &current != claim && !cancelled {
            return Err(OperationError::Transition.into());
        }
        let mut next = current.clone();
        next["updatedAt"] = self.stamp()?.into();
        next["status"] = status.into();
        let map = next.as_object_mut().ok_or(OperationError::Transition)?;
        map.remove("claimToken");
        map.remove("cancelledFrom");
        if cancelled {
            next["lateOutcome"] = true.into();
        }
        if let Some(value) = detail.filter(|s| !s.is_empty()) {
            next[if status == "succeeded" {
                "resultRef"
            } else {
                "error"
            }] = value.into();
        }
        if !self
            .store
            .compare_and_set(&self.key(id), &current, next, None)
            .await?
        {
            return Err(OperationError::Transition.into());
        }
        Ok(())
    }
    pub(crate) async fn interrupt_payment(
        &self,
        claim: &Value,
        dispatched: bool,
    ) -> StoreResult<bool> {
        let interrupted =
            dispatched && claim["status"] == "cancelled" && claim["cancelledFrom"] == "running";
        if claim["status"] != "running" && !interrupted {
            return Ok(false);
        }
        let mut next = claim.clone();
        let fields = next.as_object_mut().ok_or(OperationError::Transition)?;
        fields.remove("claimToken");
        fields.remove("cancelledFrom");
        next["status"] = if dispatched { "unknown" } else { "pending" }.into();
        next["updatedAt"] = self.stamp()?.into();
        if dispatched {
            next["error"] = "Interrupted while recording the provider outcome".into();
        }
        self.store
            .compare_and_set(
                &self.key(claim["id"].as_str().ok_or(OperationError::Transition)?),
                claim,
                next,
                None,
            )
            .await
    }
    pub async fn succeed(&self, id: &str, result: Option<&str>) -> StoreResult<Value> {
        self.change(
            id,
            None,
            &["pending", "running", "cancelled"],
            "succeeded",
            json!({"resultRef":result.filter(|s|!s.is_empty())}),
        )
        .await
    }
    pub async fn fail(&self, id: &str, detail: &str) -> StoreResult<Value> {
        self.change(
            id,
            None,
            &["pending", "running"],
            "failed",
            json!({"error":detail}),
        )
        .await
    }
    pub async fn mark_unknown(&self, id: &str, detail: Option<&str>) -> StoreResult<Value> {
        self.change(
            id,
            None,
            &["pending", "running", "cancelled"],
            "unknown",
            json!({"error":detail.filter(|s|!s.is_empty())}),
        )
        .await
    }
    pub async fn reconcile(
        &self,
        id: &str,
        status: &str,
        result: Option<&str>,
        note: Option<&str>,
    ) -> StoreResult<Value> {
        if !matches!(status, "succeeded" | "failed") {
            return Err(OperationError::Transition.into());
        }
        self.change(id,None,&["unknown"],"reconciled",json!({"reconciledAs":status,"resultRef":result.filter(|s|!s.is_empty()),"error":note.filter(|s|!s.is_empty())})).await
    }
    pub async fn cancel(&self, id: &str, caller: Option<&Principal>) -> StoreResult<Value> {
        self.change(
            id,
            caller,
            &["pending", "running"],
            "cancelled",
            Value::Null,
        )
        .await
    }
    pub async fn retry(
        &self,
        id: &str,
        caller: Option<&Principal>,
        force: bool,
    ) -> StoreResult<RetryOutcome> {
        let record = self.read(id).await?.ok_or(OperationError::Unknown)?;
        if !self.may(&record, caller) {
            return Err(OperationError::Ownership.into());
        }
        let status = record["status"]
            .as_str()
            .ok_or(OperationError::Transition)?;
        let reason = match status {
            "pending" | "running" => "already in flight",
            "succeeded" => "already succeeded",
            "unknown" if record["upstreamIdempotent"] != true && !force => {
                "outcome unknown; reconcile before retrying (or force if you accept the risk)"
            }
            "cancelled" if !force => "cancelled; use force to restart it",
            "reconciled" if record["reconciledAs"] == "succeeded" => "reconciled as succeeded",
            _ => "",
        };
        if !reason.is_empty() {
            return Ok(RetryOutcome {
                record,
                allowed: false,
                reason: reason.into(),
            });
        }
        let restart = matches!(status, "unknown" | "cancelled");
        let next = self
            .change(
                id,
                caller,
                &[status],
                "pending",
                json!({"restartedFrom":restart.then_some(status)}),
            )
            .await?;
        let mut reason = format!("attempt {}", next["attempt"]);
        if restart {
            reason.push_str(&format!("; restarted after {status} - the earlier attempt may already have taken effect upstream"))
        }
        Ok(RetryOutcome {
            record: next,
            allowed: true,
            reason,
        })
    }

    /// Offline migration. Keep apply false for the preflight. Stop writers before applying.
    pub async fn migrate(&self, to: &str, apply: bool) -> StoreResult<Value> {
        let (source, dest) = match to {
            "legacy" => (self.key(""), self.prefix.clone()),
            "op" => (self.prefix.clone(), self.key("")),
            _ => return Err("invalid migration direction".into()),
        };
        let mut rows = vec![];
        let mut blocked = vec![];
        let mut invalid = vec![];
        let (mut copied, mut skipped) = (0, 0);
        for key in self.store.list(&source).await? {
            if to == "op" && (key.starts_with(&dest) || key.starts_with(&format!("{source}lock:")))
            {
                continue;
            }
            let id = key
                .strip_prefix(&source)
                .ok_or("bad key prefix")?
                .to_owned();
            let row = match self.store.get(&key).await {
                Ok(Some(v)) => v,
                Ok(None) => continue,
                Err(e) if e.is::<serde_json::Error>() => Value::Null,
                Err(e) => return Err(e),
            };
            if row["id"] != id || !row["status"].is_string() {
                if to == "legacy" && id.starts_with("pay2:") {
                    blocked.push(json!({"id":id,"key":key,"status":null,"state":"unresolved"}));
                }
                invalid.push(key);
                skipped += 1;
                continue;
            }
            if to == "legacy" && id.starts_with("pay2:") {
                let mut state = row["status"].as_str();
                if state == Some("reconciled") {
                    state = row["reconciledAs"].as_str()
                }
                let label = match state {
                    Some("pending" | "running") => "in-flight",
                    Some("succeeded") => "settled",
                    Some("unknown") | None => "unresolved",
                    _ => "failed",
                };
                blocked.push(json!({"id":id,"key":key,"status":row["status"],"state":label}));
            }
            rows.push((id, row));
        }
        if !blocked.is_empty() {
            return Ok(
                json!({"to":to,"applied":false,"copied":0,"skipped":skipped,"blocked":blocked,"invalid":invalid}),
            );
        }
        for (id, mut row) in rows {
            let key = format!("{dest}{id}");
            let old = match self.store.get(&key).await {
                Ok(v) => v,
                Err(e) if e.is::<serde_json::Error>() => {
                    invalid.push(key);
                    skipped += 1;
                    continue;
                }
                Err(e) => return Err(e),
            };
            if let Some(old) = old
                && (old["tool"] == DOWNGRADE_FENCE
                    || row["updatedAt"].as_str() <= old["updatedAt"].as_str())
            {
                skipped += 1;
                continue;
            }
            if to == "legacy"
                && id.starts_with("pay:")
                && row["status"] == "reconciled"
                && row["reconciledAs"] == "failed"
            {
                row["status"] = "failed".into();
                if row["error"].is_null() {
                    row["error"] = "reconciled as failed at the provider".into()
                }
            }
            if apply {
                self.store.set(&key, row, None).await?
            }
            copied += 1;
        }
        Ok(
            json!({"to":to,"applied":apply,"copied":copied,"skipped":skipped,"blocked":[],"invalid":invalid}),
        )
    }
}

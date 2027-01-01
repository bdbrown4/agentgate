//! In-process failpoints for testing before-write and lost-reply paths.
//! No backing services, sockets or credentials.
use agentgate_connect::state::{MemoryStore, StateStore, StoreResult};
use async_trait::async_trait;
use serde_json::Value;
use std::{sync::Mutex, time::Duration};

struct Failure {
    operation: &'static str,
    prefix: &'static str,
    message: &'static str,
}

#[derive(Default)]
pub struct Flaky {
    pub inner: MemoryStore,
    pub paused: tokio::sync::Notify,
    pub resume: tokio::sync::Notify,
    failures: Mutex<Vec<Failure>>,
}
impl Flaky {
    pub fn once(&self, op: &'static str, prefix: &'static str) {
        self.fail_once(op, prefix, "injected store failure");
    }
    pub fn fail_once(&self, operation: &'static str, prefix: &'static str, message: &'static str) {
        self.failures.lock().unwrap().push(Failure {
            operation,
            prefix,
            message,
        });
    }
    fn check(&self, op: &str, key: &str) -> StoreResult<()> {
        let mut pending = self.failures.lock().unwrap();
        if let Some(at) = pending
            .iter()
            .position(|f| f.operation == op && key.starts_with(f.prefix))
        {
            return Err(pending.remove(at).message.into());
        }
        Ok(())
    }
    pub fn checked(&self) {
        assert!(
            self.failures.lock().unwrap().is_empty(),
            "unused store failure"
        );
    }
}
#[async_trait]
impl StateStore for Flaky {
    fn take_is_atomic(&self) -> bool {
        true
    }
    async fn get(&self, k: &str) -> StoreResult<Option<Value>> {
        self.check("get", k)?;
        let value = self.inner.get(k).await?;
        if value.as_ref().is_some_and(|row| row["status"] == "running") {
            self.check("read_running", k)?;
            if self.check("pause_read_running", k).is_err() {
                self.paused.notify_one();
                self.resume.notified().await;
            }
        }
        Ok(value)
    }
    async fn set(&self, k: &str, val: Value, ttl: Option<Duration>) -> StoreResult<()> {
        self.check("set", k)?;
        self.inner.set(k, val, ttl).await?;
        self.check("after_set", k)
    }
    async fn add(&self, k: &str, val: Value, ttl: Option<Duration>) -> StoreResult<bool> {
        self.check("add", k)?;
        let r = self.inner.add(k, val, ttl).await?;
        if self.check("pause_after_add", k).is_err() {
            self.paused.notify_one();
            self.resume.notified().await;
        }
        self.check("after_add", k)?;
        Ok(r)
    }
    async fn compare_and_set(
        &self,
        k: &str,
        expected: &Value,
        new: Value,
        ttl: Option<Duration>,
    ) -> StoreResult<bool> {
        self.check("cas", k)?;
        let r = self.inner.compare_and_set(k, expected, new, ttl).await?;
        if self.check("pause_after_cas", k).is_err() {
            self.paused.notify_one();
            self.resume.notified().await;
        }
        self.check("after_cas", k)?;
        Ok(r)
    }
    async fn delete(&self, k: &str) -> StoreResult<()> {
        self.check("delete", k)?;
        self.inner.delete(k).await
    }
    async fn take(&self, k: &str) -> StoreResult<Option<Value>> {
        self.check("take", k)?;
        self.inner.take(k).await
    }
    async fn incr(&self, k: &str, ttl: Option<Duration>) -> StoreResult<i64> {
        if self.check("stall_incr", k).is_err() {
            return std::future::pending().await;
        }
        self.check("incr", k)?;
        self.inner.incr(k, ttl).await
    }
    async fn list(&self, prefix: &str) -> StoreResult<Vec<String>> {
        self.check("list", prefix)?;
        self.inner.list(prefix).await
    }
    async fn clear(&self) -> StoreResult<()> {
        self.inner.clear().await
    }
}

use super::*;
use std::collections::VecDeque;

/// Apply a task mutation. A state-backed store may rerun this pure callback
/// after a conflict, so it must not dispatch work, send responses or perform IO.
pub type TaskMutation<'a> =
    dyn Fn(&mut Option<Value>) -> GatewayResult<TaskChange> + Send + Sync + 'a;
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TaskChange {
    /// Ignore a late event and return the saved task, if any.
    Keep,
    /// Persist the change without copying the entire task into the response.
    Save,
    /// Persist and return the new task, for example after a cancellation.
    SaveAndReturn,
}

fn checked(id: &str, value: Option<Value>) -> GatewayResult {
    value
        .filter(|v| !id.is_empty() && v["id"] == id)
        .ok_or_else(|| GatewayError::internal("A2A task mutation changed the id"))
}

/// A version-independent task and ownership record with optional expiry.
pub struct StateTaskStore {
    pub store: SharedStore,
    pub ttl: Option<Duration>,
}
#[async_trait]
impl AgentTaskStore for StateTaskStore {
    async fn get(&self, id: &str) -> GatewayResult<Option<Value>> {
        self.store
            .get(&format!("a2a:task:{id}"))
            .await
            .map_err(|_| GatewayError::internal("Cannot read A2A task"))
    }
    async fn set(&self, task: Value) -> GatewayResult<()> {
        let id = str_field(&task, "id");
        if id.is_empty() {
            return Err(GatewayError::internal("Missing task id"));
        }
        self.store
            .set(&format!("a2a:task:{id}"), task, self.ttl)
            .await
            .map_err(|_| GatewayError::internal("Cannot save A2A task"))
    }
    async fn update(&self, id: &str, mutate: &TaskMutation<'_>) -> GatewayResult<Option<Value>> {
        let key = format!("a2a:task:{id}");
        for _ in 0..128 {
            let previous = self.get(id).await?;
            let mut task = previous.clone();
            let change = mutate(&mut task)?;
            if change == TaskChange::Keep {
                return Ok(previous);
            }
            let task = checked(id, task)?;
            let result = (change == TaskChange::SaveAndReturn).then(|| task.clone());
            let stored = if let Some(old) = previous {
                self.store.compare_and_set(&key, &old, task, self.ttl).await
            } else {
                self.store.add(&key, task, self.ttl).await
            }
            .map_err(|_| GatewayError::internal("Cannot save A2A task"))?;
            if stored {
                return Ok(result);
            }
            tokio::task::yield_now().await;
        }
        Err(GatewayError::internal("A2A task contention limit"))
    }
}

#[async_trait]
pub trait AgentTaskStore: Send + Sync {
    async fn get(&self, id: &str) -> GatewayResult<Option<Value>>;
    async fn set(&self, task: Value) -> GatewayResult<()>;
    /// The gateway serializes local writes per task. Custom stores shared by
    /// multiple gateways must override this with an atomic update or CAS loop.
    async fn update(&self, id: &str, mutate: &TaskMutation<'_>) -> GatewayResult<Option<Value>> {
        let mut task = self.get(id).await?;
        let change = mutate(&mut task)?;
        if change == TaskChange::Keep {
            return Ok(task);
        }
        let task = checked(id, task)?;
        let result = (change == TaskChange::SaveAndReturn).then(|| task.clone());
        self.set(task).await?;
        Ok(result)
    }
}
pub struct MemoryTaskStore {
    limit: usize,
    tasks: Mutex<VecDeque<(String, Option<Value>)>>,
}
impl MemoryTaskStore {
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            tasks: Mutex::new(VecDeque::new()),
        }
    }
}
impl Default for MemoryTaskStore {
    fn default() -> Self {
        Self::new(1000)
    }
}
#[async_trait]
impl AgentTaskStore for MemoryTaskStore {
    async fn get(&self, id: &str) -> GatewayResult<Option<Value>> {
        Ok(self
            .tasks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .find(|(key, _)| key == id)
            .and_then(|(_, v)| v.clone()))
    }
    async fn set(&self, task: Value) -> GatewayResult<()> {
        let mut tasks = self
            .tasks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let key = str_field(&task, "id").to_owned();
        if key.is_empty() {
            return Err(GatewayError::internal("Missing task id"));
        }
        tasks.retain(|(id, _)| id != &key);
        tasks.push_back((key, Some(task)));
        if tasks.len() > self.limit {
            tasks.pop_front();
        }
        Ok(())
    }
    async fn update(&self, id: &str, mutate: &TaskMutation<'_>) -> GatewayResult<Option<Value>> {
        let mut tasks = self
            .tasks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let position = tasks.iter().position(|(key, _)| key == id);
        let mut new = None;
        let task = match position {
            Some(i) => &mut tasks[i].1,
            None => &mut new,
        };
        // The mutation only touches the changed parts, never cloning the
        // history and previous chunks during a normal streaming update.
        let change = mutate(task)?;
        if change == TaskChange::Keep {
            return Ok(task.clone());
        }
        let next = checked(id, task.take())?;
        let result = (change == TaskChange::SaveAndReturn).then(|| next.clone());
        if let Some(i) = position {
            tasks.remove(i);
        }
        tasks.push_back((id.to_string(), Some(next)));
        if tasks.len() > self.limit {
            tasks.pop_front();
        }
        Ok(result)
    }
}

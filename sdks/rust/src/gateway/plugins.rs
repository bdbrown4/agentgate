//! Live registrations share the same validated declaration across discovery and calls.
use super::*;
use std::sync::RwLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistryConflictError {
    pub key: String,
    pub existing_owner: String,
    pub new_owner: String,
}
impl std::fmt::Display for RegistryConflictError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} is owned by {}. Cannot register for {}.",
            self.key, self.existing_owner, self.new_owner
        )
    }
}
impl std::error::Error for RegistryConflictError {}
struct Row<T> {
    key: String,
    owner: String,
    item: Arc<T>,
}
struct Rows<T> {
    revision: u64,
    items: Vec<Row<T>>,
}

/// An ordered provider. Read handles never hold the lock across an await.
pub struct Registry<T> {
    rows: RwLock<Rows<T>>,
}
impl<T> Default for Registry<T> {
    fn default() -> Self {
        Self {
            rows: RwLock::new(Rows {
                revision: 0,
                items: vec![],
            }),
        }
    }
}
impl<T> Registry<T> {
    pub(super) fn registrations(&self) -> Vec<(String, String, Arc<T>)> {
        self.rows
            .read()
            .unwrap()
            .items
            .iter()
            .map(|row| (row.key.clone(), row.owner.clone(), row.item.clone()))
            .collect()
    }
    pub fn register(&self, key: &str, item: T, owner: &str) -> Result<(), RegistryConflictError> {
        let mut rows = self.rows.write().unwrap();
        if let Some(existing) = rows.items.iter().find(|r| r.key == key) {
            return Err(RegistryConflictError {
                key: key.into(),
                existing_owner: existing.owner.clone(),
                new_owner: owner.into(),
            });
        }
        rows.items.push(Row {
            key: key.into(),
            owner: owner.into(),
            item: Arc::new(item),
        });
        rows.revision += 1;
        Ok(())
    }
    pub fn unregister(&self, key: &str) -> bool {
        let mut rows = self.rows.write().unwrap();
        let Some(i) = rows.items.iter().position(|r| r.key == key) else {
            return false;
        };
        let old = rows.items.remove(i);
        rows.revision += 1;
        drop(rows);
        drop(old);
        true
    }
    pub fn list(&self) -> Vec<Arc<T>> {
        self.rows
            .read()
            .unwrap()
            .items
            .iter()
            .map(|r| r.item.clone())
            .collect()
    }
    pub fn get(&self, key: &str) -> Option<Arc<T>> {
        self.rows
            .read()
            .unwrap()
            .items
            .iter()
            .find(|r| r.key == key)
            .map(|r| r.item.clone())
    }
    pub fn owner_of(&self, key: &str) -> Option<String> {
        self.rows
            .read()
            .unwrap()
            .items
            .iter()
            .find(|r| r.key == key)
            .map(|r| r.owner.clone())
    }
    pub fn revision(&self) -> u64 {
        self.rows.read().unwrap().revision
    }
    pub fn has(&self, key: &str) -> bool {
        self.get(key).is_some()
    }
    pub fn len(&self) -> usize {
        self.rows.read().unwrap().items.len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Read-only host view with detached descriptor copies, including private entries.
pub struct ToolProvider<'a> {
    gateway: &'a AgentGateway,
    kind: &'a str,
}
fn metadata(e: &Entry) -> Value {
    let mut doc = e.info.clone();
    if !e.scopes.is_empty() {
        doc["scopes"] = json!(e.scopes)
    }
    doc
}
impl ToolProvider<'_> {
    pub fn revision(&self) -> u64 {
        if self.kind == "skills" {
            self.gateway.skills.revision()
        } else {
            self.gateway
                .entries
                .get(self.kind)
                .map_or(0, Registry::revision)
        }
    }
    pub fn get(&self, key: &str) -> Option<Value> {
        if self.kind == "skills" {
            self.gateway.skills.get(key).map(|v| (*v).clone())
        } else {
            self.gateway
                .entries
                .get(self.kind)?
                .get(key)
                .map(|e| metadata(&e))
        }
    }
    pub fn owner_of(&self, key: &str) -> Option<String> {
        if self.kind == "skills" {
            self.gateway.skills.owner_of(key)
        } else {
            self.gateway.entries.get(self.kind)?.owner_of(key)
        }
    }
    pub fn has(&self, key: &str) -> bool {
        self.owner_of(key).is_some()
    }
    pub fn list(&self) -> Vec<Value> {
        if self.kind == "skills" {
            return self
                .gateway
                .skills
                .list()
                .iter()
                .map(|v| v.as_ref().clone())
                .collect();
        }
        self.gateway
            .entries
            .get(self.kind)
            .into_iter()
            .flat_map(Registry::list)
            .map(|e| metadata(&e))
            .collect()
    }
}

pub struct PluginApi<'a> {
    pub gateway: &'a AgentGateway,
    pub name: &'a str,
    pub namespace: &'a str,
}
impl PluginApi<'_> {
    fn prefixed(&self, mut descriptor: Value, key: &str) -> GatewayResult {
        let name = str_field(&descriptor, key);
        if name.is_empty() {
            return Err(GatewayError::internal("Missing identifier"));
        }
        if !self.namespace.is_empty() {
            descriptor[key] = json!(format!("{}__{name}", self.namespace))
        }
        Ok(descriptor)
    }
    /// The advertised input schema describes the wire object. The parser replaces
    /// plain input validation and returns the object for approval, hooks and execution.
    pub fn tool_with_parser<P, PFut, F, Fut>(
        &self,
        descriptor: Value,
        parse: P,
        f: F,
    ) -> GatewayResult<()>
    where
        P: Fn(Value) -> PFut + Send + Sync + 'static,
        PFut: Future<Output = GatewayResult> + Send + 'static,
        F: Fn(Value, Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = GatewayResult> + Send + 'static,
    {
        self.gateway.register_parsed(
            "tools",
            self.prefixed(descriptor, "name")?,
            handler(f),
            self.name,
            Some(Arc::new(move |v| Box::pin(parse(v)))),
        )
    }
    pub fn tool<F, Fut>(&self, descriptor: Value, f: F) -> GatewayResult<()>
    where
        F: Fn(Value, Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = GatewayResult> + Send + 'static,
    {
        self.gateway.register_named(
            "tools",
            self.prefixed(descriptor, "name")?,
            handler(f),
            self.name,
        )
    }
    pub fn imported(&self, tool: ImportedTool) -> GatewayResult<()> {
        self.gateway.register_named(
            "tools",
            self.prefixed(tool.descriptor, "name")?,
            tool.handler,
            self.name,
        )
    }
    pub fn prompt<F, Fut>(&self, descriptor: Value, f: F) -> GatewayResult<()>
    where
        F: Fn(Value, Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = GatewayResult> + Send + 'static,
    {
        self.gateway.register_named(
            "prompts",
            self.prefixed(descriptor, "name")?,
            handler(f),
            self.name,
        )
    }
    pub fn resource<F, Fut>(&self, descriptor: Value, f: F) -> GatewayResult<()>
    where
        F: Fn(Value, Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = GatewayResult> + Send + 'static,
    {
        self.gateway
            .register_named("resources", descriptor, handler(f), self.name)
    }
    pub fn skill(&self, skill: Value) -> GatewayResult<()> {
        self.gateway
            .add_skill(self.prefixed(skill, "id")?, self.name)
    }
}
impl AgentGateway {
    /// Run trusted named setup, even after creating a shared Axum router.
    pub fn use_named(
        &self,
        name: &str,
        namespace: &str,
        setup: impl FnOnce(PluginApi<'_>) -> GatewayResult<()>,
    ) -> GatewayResult<()> {
        if name.is_empty() {
            return Err(GatewayError::internal("A plugin needs a name"));
        }
        setup(PluginApi {
            gateway: self,
            name,
            namespace,
        })
    }
    pub fn provider<'a>(&'a self, kind: &'a str) -> ToolProvider<'a> {
        ToolProvider {
            gateway: self,
            kind,
        }
    }
    pub fn unregister(&self, kind: &str, key: &str) -> bool {
        if kind == "skills" {
            self.skills.unregister(key)
        } else {
            self.entries
                .get(kind)
                .is_some_and(|reg| reg.unregister(key))
        }
    }
    pub fn skill(&self, value: Value) -> GatewayResult<()> {
        self.add_skill(value, "gateway")
    }
    pub(super) fn add_skill(&self, value: Value, owner: &str) -> GatewayResult<()> {
        let id = str_field(&value, "id").to_owned();
        if id.trim().is_empty() {
            return Err(GatewayError::internal("A skill needs an identifier"));
        }
        self.skills
            .register(&id, value, owner)
            .map_err(GatewayError::conflict)
    }
}

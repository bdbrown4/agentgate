//! Bounded in-process host permissions. Independent of MCP scope enforcement.
use crate::gateway::Principal;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(PartialEq, Eq, Default, Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PolicyEffect {
    Allow,
    Deny,
    #[default]
    Ask,
}
use PolicyEffect::*;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyRule {
    pub effect: PolicyEffect,
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub read: bool,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub expires_at: Option<u64>,
    #[serde(default)]
    pub max_uses: Option<u64>,
    #[serde(default)]
    pub per_principal: Option<u64>,
}
fn time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
impl PolicyRule {
    pub fn new(effect: PolicyEffect, tool: Option<&str>) -> Self {
        Self {
            effect,
            tool: tool.map(str::to_owned),
            read: false,
            scopes: vec![],
            expires_at: None,
            max_uses: None,
            per_principal: None,
        }
    }
    pub fn read_only(tool: Option<&str>) -> Self {
        Self {
            read: true,
            ..Self::new(Allow, tool)
        }
    }
    pub fn denied(tool: Option<&str>) -> Self {
        Self::new(Deny, tool)
    }
    pub fn ask_every_time(tool: Option<&str>) -> Self {
        Self::new(Ask, tool)
    }
    pub fn allow_once(tool: Option<&str>) -> Self {
        Self::bounded(1, tool)
    }
    pub fn bounded(uses: u64, tool: Option<&str>) -> Self {
        Self {
            max_uses: Some(uses),
            ..Self::new(Allow, tool)
        }
    }
    pub fn time_limited(duration: Duration, tool: Option<&str>) -> Self {
        let ms = u64::try_from(duration.as_millis()).unwrap_or(u64::MAX);
        Self {
            expires_at: Some(time_ms().saturating_add(ms)),
            ..Self::new(Allow, tool)
        }
    }
    fn wildcard(&self) -> bool {
        matches!(self.tool.as_deref(), None | Some("" | "*"))
    }
}

#[derive(Clone, Debug)]
pub struct PolicyDecision {
    pub effect: PolicyEffect,
    pub reason: &'static str,
    pub rule: Option<Arc<PolicyRule>>,
    pub consumed: bool,
}

struct Entry {
    rule: Arc<PolicyRule>,
    uses: u64,
    counts: HashMap<String, u64>,
}
impl Entry {
    fn new(r: PolicyRule) -> Self {
        Self {
            rule: Arc::new(r),
            uses: 0,
            counts: HashMap::new(),
        }
    }
    fn tick(&mut self, p: &Principal) {
        self.uses = self.uses.saturating_add(1);
        if self.rule.per_principal.is_some() {
            *self.counts.entry(p.id.clone()).or_default() += 1;
        }
    }
}
#[derive(Default)]
struct States {
    paused: bool,
    items: Vec<Entry>,
}
type ReadOnlyCheck = Arc<dyn Fn(&str) -> bool + Send + Sync>;

#[derive(Default)]
struct Predicates {
    read_only: Option<bool>,
    now: Option<u64>,
}
/// Rule predicates should be pure. They run outside the state lock, with
/// their results captured once per decision. A failed predicate denies access.
pub struct ToolPolicy {
    states: Mutex<States>,
    pub now: Arc<dyn Fn() -> u64 + Send + Sync>,
    pub default_effect: PolicyEffect,
    pub is_read_only: Option<ReadOnlyCheck>,
}
impl Default for ToolPolicy {
    fn default() -> Self {
        Self::new([])
    }
}
impl ToolPolicy {
    pub fn new(rules: impl IntoIterator<Item = PolicyRule>) -> Self {
        Self {
            states: Mutex::new(States {
                paused: false,
                items: rules.into_iter().map(Entry::new).collect(),
            }),
            now: Arc::new(time_ms),
            default_effect: Ask,
            is_read_only: None,
        }
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, States> {
        self.states.lock().expect("policy lock poisoned")
    }
    pub fn pause(&self) {
        self.lock().paused = true
    }
    pub fn resume(&self) {
        self.lock().paused = false
    }
    pub fn paused(&self) -> bool {
        self.lock().paused
    }
    pub fn add_rule(&self, r: PolicyRule) {
        self.lock().items.push(Entry::new(r))
    }
    pub fn rules(&self) -> Vec<Arc<PolicyRule>> {
        self.lock().items.iter().map(|s| s.rule.clone()).collect()
    }
    pub fn revoke(&self, tool: Option<&str>) -> usize {
        let mut states = self.lock();
        let before = states.items.len();
        states.items.retain(|s| match tool {
            None | Some("") => false,
            Some("*") => !s.rule.wildcard(),
            Some(t) => s.rule.tool.as_deref() != Some(t),
        });
        before - states.items.len()
    }
    fn checked<T>(
        &self,
        tool: &str,
        denied: T,
        evaluate: impl FnOnce(&mut States, &Predicates) -> T,
    ) -> T {
        let mut checks = Predicates::default();
        loop {
            let mut state = self.lock();
            if state.paused {
                return evaluate(&mut state, &checks);
            }
            let relevant = state
                .items
                .iter()
                .map(|e| e.rule.as_ref())
                .filter(|r| r.wildcard() || r.tool.as_deref() == Some(tool));
            let read = checks.read_only.is_none() && relevant.clone().any(|r| r.read);
            let timed = checks.now.is_none() && relevant.clone().any(|r| r.expires_at.is_some());
            if !read && !timed {
                // Selection, counter limits and increments remain atomic.
                return evaluate(&mut state, &checks);
            }
            drop(state);
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                if read {
                    checks.read_only = Some(self.is_read_only.as_ref().is_some_and(|f| f(tool)));
                }
                if timed {
                    checks.now = Some((self.now)());
                }
            }))
            .is_err()
            {
                return denied;
            }
        }
    }
    fn failed_check() -> PolicyDecision {
        PolicyDecision {
            effect: Deny,
            reason: "denied",
            rule: None,
            consumed: false,
        }
    }
    fn matches(s: &Entry, tool: &str, p: &Principal, checks: &Predicates) -> bool {
        let r = &s.rule;
        (r.wildcard() || r.tool.as_deref() == Some(tool))
            && (!r.read || checks.read_only == Some(true))
            && r.scopes.iter().all(|scope| p.scopes.contains(scope))
            && r.expires_at
                .is_none_or(|ms| checks.now.is_some_and(|now| now < ms))
            && r.max_uses.is_none_or(|max| s.uses < max)
            && r.per_principal
                .is_none_or(|max| s.counts.get(&p.id).copied().unwrap_or(0) < max)
    }
    fn choose(
        &self,
        states: &States,
        tool: &str,
        p: &Principal,
        checks: &Predicates,
    ) -> (PolicyDecision, Option<usize>) {
        if states.paused {
            return (
                PolicyDecision {
                    effect: Deny,
                    reason: "paused",
                    rule: None,
                    consumed: false,
                },
                None,
            );
        }
        let best = states
            .items
            .iter()
            .enumerate()
            .filter(|(_, s)| Self::matches(s, tool, p, checks))
            .min_by_key(|(_, s)| (s.rule.effect != Deny, s.rule.wildcard()));
        if let Some((i, s)) = best {
            let effect = s.rule.effect;
            let reason = match effect {
                Allow => "allowed",
                Ask => "ask",
                Deny => "denied",
            };
            return (
                PolicyDecision {
                    effect,
                    reason,
                    rule: Some(s.rule.clone()),
                    consumed: false,
                },
                Some(i),
            );
        }
        (
            PolicyDecision {
                effect: self.default_effect,
                reason: "default",
                rule: None,
                consumed: false,
            },
            None,
        )
    }
    pub fn decide(&self, tool: &str, p: &Principal) -> PolicyDecision {
        self.checked(tool, Self::failed_check(), |states, c| {
            self.choose(states, tool, p, c).0
        })
    }
    pub fn authorize(&self, tool: &str, p: &Principal) -> PolicyDecision {
        self.checked(tool, Self::failed_check(), |states, c| {
            let (mut result, index) = self.choose(states, tool, p, c);
            if result.effect == Allow
                && let Some(index) = index
            {
                states.items[index].tick(p);
                result.consumed = true;
            }
            result
        })
    }
    pub fn consume(&self, tool: &str, p: &Principal, rule: Option<&Arc<PolicyRule>>) -> bool {
        self.checked(tool, false, |states, c| {
            if states.paused {
                return false;
            }
            let Some(rule) = rule
                .cloned()
                .or_else(|| self.choose(states, tool, p, c).0.rule)
            else {
                return true;
            };
            if let Some(state) = states
                .items
                .iter_mut()
                .find(|s| Arc::ptr_eq(&s.rule, &rule) && Self::matches(s, tool, p, c))
            {
                state.tick(p);
                return true;
            }
            false
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    #[test]
    fn callback_panic_can_never_disable_pause_or_skip_to_allow() {
        let mut policy = ToolPolicy::new([PolicyRule::read_only(Some("lookup"))]);
        policy.default_effect = Allow;
        let first = AtomicBool::new(true);
        policy.is_read_only = Some(Arc::new(move |_| {
            assert!(!first.swap(false, Ordering::SeqCst), "fixture predicate");
            true
        }));
        let user = Principal::guest("");
        assert_eq!(policy.authorize("lookup", &user).effect, Deny);
        policy.pause();
        assert_eq!(policy.decide("lookup", &user).reason, "paused");
        policy.resume();
        assert!(policy.authorize("lookup", &user).consumed);
    }
}

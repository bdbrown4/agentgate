use crate::{operations::hash_arguments, state::StoreResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeSet, fmt};

pub const MAX_MINOR: u64 = 9_007_199_254_740_991;
pub const SPENDING_ACTIONS: [&str; 4] = ["authorize", "pay", "capture", "refund"];

/// One exact asset, its scale and optional settlement network.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MoneyFormat {
    pub code: String,
    pub decimals: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network: Option<String>,
}
impl MoneyFormat {
    pub fn new(code: &str, decimals: u8, network: Option<&str>) -> StoreResult<Self> {
        let asset = Self {
            code: code.into(),
            decimals,
            network: network.map(str::to_owned),
        };
        asset.validate()?;
        Ok(asset)
    }
    pub fn validate(&self) -> StoreResult<()> {
        if !(2..=16).contains(&self.code.len())
            || !self.code.as_bytes()[0].is_ascii_uppercase()
            || !self
                .code
                .bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            || self.decimals > 18
        {
            return Err("invalid currency code or precision".into());
        }
        if let Some(n) = &self.network
            && (!n.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                || !n
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b":._-".contains(&c)))
        {
            return Err("invalid asset network".into());
        }
        Ok(())
    }
}
/// An amount in integer minor units. Floats are never used during parsing or addition.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Money {
    pub minor: u64,
    pub format: MoneyFormat,
}
impl Money {
    pub fn new(minor: u64, format: MoneyFormat) -> StoreResult<Self> {
        let m = Self { minor, format };
        m.validate(true, None)?;
        Ok(m)
    }
    pub fn validate(&self, allow_zero: bool, max: Option<u64>) -> StoreResult<()> {
        self.format.validate()?;
        if self.minor > MAX_MINOR || max.is_some_and(|n| self.minor > n) {
            return Err("amount exceeds maximum".into());
        }
        if !allow_zero && self.minor == 0 {
            return Err("Amount must be greater than zero".into());
        }
        Ok(())
    }
    pub fn parse(text: &str, format: MoneyFormat) -> StoreResult<Self> {
        format.validate()?;
        let t = text.trim();
        let (whole, frac) = match t.split_once('.') {
            Some((_, "")) => return Err("malformed decimal".into()),
            Some(v) => v,
            None => (t, ""),
        };
        if whole.is_empty()
            || !whole
                .bytes()
                .chain(frac.bytes())
                .all(|c| c.is_ascii_digit())
            || frac.len() > format.decimals as usize
        {
            return Err("malformed amount or excess decimal precision".into());
        }
        let raw = format!(
            "{whole}{frac}{}",
            "0".repeat(format.decimals as usize - frac.len())
        );
        Self::new(raw.parse()?, format)
    }
    pub fn checked_add(&self, other: &Self) -> StoreResult<Self> {
        if self.format != other.format {
            return Err("currencies must match exactly".into());
        }
        Self::new(
            self.minor
                .checked_add(other.minor)
                .ok_or("amount overflow")?,
            self.format.clone(),
        )
    }
    pub fn to_terms(&self) -> Value {
        let mut value = json!(self.format);
        value["minor"] = self.minor.into();
        value
    }
}
impl fmt::Display for Money {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let scale = self.format.decimals as usize;
        let mut digits = format!("{:0width$}", self.minor, width = scale + 1);
        if scale != 0 {
            digits.insert(digits.len() - scale, '.');
        }
        write!(f, "{digits} {}", self.format.code)?;
        if let Some(n) = &self.format.network {
            write!(f, " ({n})")?;
        }
        Ok(())
    }
}
pub fn assert_money(value: &Value, allow_zero: bool, max: Option<u64>) -> StoreResult<Money> {
    let m: Money = serde_json::from_value(value.clone())?;
    m.validate(allow_zero, max)?;
    Ok(m)
}
pub fn payment_scope(action: &str) -> String {
    format!("payments:{action}")
}
pub fn actions_from_scopes<T: AsRef<str>>(scopes: &[T]) -> BTreeSet<&'static str> {
    let mut actions = BTreeSet::new();
    for a in [
        "read",
        "quote",
        "authorize",
        "capture",
        "cancel",
        "refund",
        "pay",
    ] {
        if scopes.iter().any(|v| v.as_ref() == payment_scope(a)) {
            actions.insert(a);
            if a == "read" {
                actions.insert("quote");
            }
        }
    }
    actions
}
pub fn require_payment_scope<T: AsRef<str>>(scopes: &[T], action: &str) -> StoreResult<()> {
    if !actions_from_scopes(scopes).contains(action) {
        return Err(format!(
            "Missing scope payments:{action} (a {action} grant does not follow from any other)"
        )
        .into());
    }
    Ok(())
}
/// Bind approval to canonical terms including line order, expiry, method and optional metadata.
pub fn terms_fingerprint(t: &Value) -> StoreResult<String> {
    let mut items = vec![];
    for item in t["items"].as_array().ok_or("items required")? {
        items.push(json!({"id":item["id"],"quantity":item["quantity"],"unit":assert_money(&item["unit"],false,None)?.to_terms()}));
    }
    let metadata = if t["metadata"].is_null() {
        json!({})
    } else {
        t["metadata"].clone()
    };
    Ok(hash_arguments(
        &json!({"merchant":t["merchant"],"action":t["action"],"currency":t["currency"],
 "total":assert_money(&t["total"],false,None)?.to_terms(),"items":items,"method":t["method"],"expiresAt":t["expiresAt"],"metadata":metadata}),
    ))
}

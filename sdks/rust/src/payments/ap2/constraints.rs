//! Every disclosed open-mandate constraint must be understood and satisfied.
use super::*;
use chrono::{DateTime, NaiveDate};
use std::collections::HashMap;

fn date(v: &Value) -> StoreResult<i64> {
    let s = v.as_str().ok_or_else(constraint)?;
    if s.len() == 10 {
        let when = NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| constraint())?;
        return Ok(when
            .and_hms_opt(0, 0, 0)
            .ok_or_else(constraint)?
            .and_utc()
            .timestamp_millis());
    }
    Ok(DateTime::parse_from_rfc3339(s)
        .map_err(|_| constraint())?
        .timestamp_millis())
}
fn qty(v: &Value) -> StoreResult<u64> {
    if let Some(raw) = v.get("quantity") {
        positive(raw).ok_or_else(constraint)
    } else {
        Ok(1)
    }
}
fn check_items(c: &Value, v: &Value) -> StoreResult<()> {
    let mut pool = HashMap::<&str, u64>::new();
    for l in v["line_items"].as_array().ok_or_else(constraint)? {
        let id = field(l, "id");
        let n = qty(l)?;
        let count = pool.entry(id).or_default();
        if id.is_empty() || *count > MAX_MINOR - n {
            return Err(constraint());
        }
        *count += n;
    }
    for l in c["items"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(constraint)?
    {
        let mut n = qty(l)?;
        for item in l["acceptable_items"].as_array().ok_or_else(constraint)? {
            let key = field(item, "id");
            if key.is_empty() {
                return Err(constraint());
            }
            if let Some(count) = pool.get_mut(key) {
                let take = (*count).min(n);
                *count -= take;
                n -= take;
                if n == 0 {
                    break;
                }
            }
        }
        if n != 0 {
            return Err(constraint());
        }
    }
    Ok(())
}
impl Ap2Verifier {
    pub(super) fn constraints(
        &self,
        checkout: bool,
        limits: &[Value],
        v: &Value,
        hash: &str,
    ) -> StoreResult<()> {
        for c in limits {
            match field(c, "type") {
                "payment.amount_range" => {
                    let (n, code) = if checkout {
                        let total = read_checkout_total(v)?;
                        (total.minor, total.format.code)
                    } else {
                        let p = &v["payment_amount"];
                        (
                            amount(&p["amount"]).ok_or_else(constraint)?,
                            field(p, "currency").to_string(),
                        )
                    };
                    if c["currency"] != code
                        || (c.get("min").is_none() && c.get("max").is_none())
                        || c.get("min")
                            .is_some_and(|raw| amount(raw).is_none_or(|m| m > n))
                        || c.get("max")
                            .is_some_and(|raw| amount(raw).is_none_or(|m| m < n))
                    {
                        return Err(constraint());
                    }
                }
                "payment.allowed_payees" | "checkout.allowed_merchants" => {
                    let key = if c["type"] == "checkout.allowed_merchants" {
                        "merchant"
                    } else {
                        "payee"
                    };
                    if !c["allowed"]
                        .as_array()
                        .is_some_and(|list| list.iter().any(|p| same_party(p, &v[key])))
                    {
                        return Err(constraint());
                    }
                }
                "payment.reference" => {
                    if c["conditional_transaction_id"] != hash {
                        return Err(constraint());
                    }
                }
                "payment.execution_date" => {
                    let when = v
                        .get("execution_date")
                        .map(date)
                        .transpose()?
                        .unwrap_or_else(|| (self.now)());
                    let start = c.get("not_before").map(date).transpose()?;
                    let end = c.get("not_after").map(date).transpose()?;
                    if start.is_none() && end.is_none()
                        || start.is_some_and(|s| s > when)
                        || end.is_some_and(|e| e < when)
                    {
                        return Err(constraint());
                    }
                }
                "checkout.line_items" => check_items(c, v)?,
                _ => return Err(constraint()),
            }
        }
        Ok(())
    }
}

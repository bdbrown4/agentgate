//! Every disclosed open-mandate constraint must be understood and satisfied.
use super::*;
use chrono::{DateTime, NaiveDate};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::LazyLock,
};

static DATE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
    r"^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,3})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9]))?$"
).expect("valid AP2 date grammar")
});

pub(super) fn date(v: &Value) -> StoreResult<i64> {
    let s = v
        .as_str()
        .filter(|s| !s.starts_with("0000-") && DATE.is_match(s))
        .ok_or_else(constraint)?;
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
// Residual capacities let one flexible line give up an item needed by
// another. Quantities are capacities, never expanded into individual units.
#[derive(Clone, Copy)]
struct Edge {
    node: usize,
    reverse: usize,
    capacity: u64,
}
fn connect(graph: &mut [Vec<Edge>], from: usize, to: usize, n: u64) {
    let (a, b) = (graph[from].len(), graph[to].len());
    graph[from].push(Edge {
        node: to,
        reverse: b,
        capacity: n,
    });
    graph[to].push(Edge {
        node: from,
        reverse: a,
        capacity: 0,
    });
}
fn augment(graph: &mut [Vec<Edge>], sink: usize) -> u64 {
    let mut parent = vec![None; graph.len()];
    let mut queue = VecDeque::from([0usize]);
    while let Some(at) = queue.pop_front() {
        for (i, edge) in graph[at].iter().enumerate() {
            if edge.node == 0 || edge.capacity == 0 || parent[edge.node].is_some() {
                continue;
            }
            parent[edge.node] = Some((at, i));
            if edge.node == sink {
                let mut flow = u64::MAX;
                let mut cursor = sink;
                while let Some((from, i)) = parent[cursor] {
                    flow = flow.min(graph[from][i].capacity);
                    cursor = from;
                }
                cursor = sink;
                while let Some((from, i)) = parent[cursor] {
                    let rev = graph[from][i].reverse;
                    graph[from][i].capacity -= flow;
                    graph[cursor][rev].capacity += flow;
                    cursor = from;
                }
                return flow;
            }
            queue.push_back(edge.node);
        }
    }
    0
}
fn check_items(c: &Value, v: &Value) -> StoreResult<()> {
    let mut stock = BTreeMap::<&str, u64>::new();
    let mut total = 0u64;
    for line in v["line_items"].as_array().ok_or_else(constraint)? {
        let id = field(line, "id");
        let count = qty(line)?;
        if id.is_empty() || count > MAX_MINOR - total {
            return Err(constraint());
        }
        total += count;
        *stock.entry(id).or_default() += count;
    }
    let lines = c["items"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(constraint)?;
    let sink = stock.len() + lines.len() + 1;
    let mut graph = vec![Vec::new(); sink + 1];
    let mut indices = BTreeMap::new();
    for (i, (id, count)) in stock.iter().enumerate() {
        let node = lines.len() + i + 1;
        indices.insert(*id, node);
        connect(&mut graph, node, sink, *count);
    }
    let mut required = 0u64;
    for (i, line) in lines.iter().enumerate() {
        let count = qty(line)?;
        if count > total - required {
            return Err(constraint());
        }
        required += count;
        connect(&mut graph, 0, i + 1, count);
        for choice in line["acceptable_items"].as_array().ok_or_else(constraint)? {
            let id = field(choice, "id");
            if id.is_empty() {
                return Err(constraint());
            }
            if let Some(&node) = indices.get(id) {
                connect(&mut graph, i + 1, node, count)
            }
        }
    }
    if required != total {
        return Err(constraint());
    }
    while required > 0 {
        let sent = augment(&mut graph, sink);
        if sent == 0 {
            return Err(constraint());
        }
        required -= sent;
    }
    Ok(())
}
impl Ap2Verifier {
    pub(super) fn constraints(
        &self,
        checkout: bool,
        limits: &[Value],
        v: &Value,
        open_checkout_hashes: &[Value],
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
                    let id = field(c, "conditional_transaction_id");
                    if checkout
                        || id.is_empty()
                        || !open_checkout_hashes.iter().any(|hash| hash == id)
                    {
                        return Err(constraint());
                    }
                }
                "payment.execution_date" => {
                    let now = (self.now)();
                    let when = v
                        .get("execution_date")
                        .map(date)
                        .transpose()?
                        .unwrap_or(now);
                    let start = c.get("not_before").map(date).transpose()?;
                    let end = c.get("not_after").map(date).transpose()?;
                    if start.is_none() && end.is_none()
                        || start.is_some_and(|s| s > when || s > now)
                        || end.is_some_and(|e| e < when || e < now)
                        || when > now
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

//! Local relevance judgements. Never retain query text, keys or returned data in a report.
use super::{OptionsError, cases::decode};
use serde_json::{Value, json};
use std::{collections::BTreeSet, fs, io::Read, path::Path};

fn label(v: &Value, max: usize) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= max
            && s.trim_matches(' ') == s
            && !s.bytes().any(|b| b < 32 || b == 127)
            && !s.contains('\u{fffd}')
    })
}

fn field(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 64
            && !matches!(s, "prototype" | "__proto__" | "constructor")
            && (s.as_bytes()[0].is_ascii_alphabetic() || s.starts_with('_'))
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    })
}

pub(super) fn valid_rule(v: &Value, local: bool) -> bool {
    let Some(rule) = v.as_object() else {
        return false;
    };
    let Some(ids) = v["expectedIds"].as_array() else {
        return false;
    };
    if ids.len() > 1000
        || !ids.iter().all(|id| label(id, 256))
        || ids.iter().map(Value::as_str).collect::<BTreeSet<_>>().len() != ids.len()
    {
        return false;
    }
    if !rule.iter().all(|(k, x)| match k.as_str() {
        "expectedIds" => true,
        "allowExtra" => x.is_boolean() && (!ids.is_empty() || x == false),
        "maxFirstRank" => {
            !ids.is_empty()
                && x.as_f64()
                    .is_some_and(|n| (1.0..=1000.0).contains(&n) && n.fract() == 0.0)
        }
        "itemsPath" | "idField" => local,
        "query" | "resultIds" => !local,
        _ => false,
    }) {
        return false;
    }
    if local {
        v["itemsPath"]
            .as_array()
            .is_some_and(|p| p.len() <= 8 && p.iter().all(field))
            && field(&v["idField"])
    } else {
        label(&v["query"], 512)
            && v["resultIds"]
                .as_array()
                .is_some_and(|a| a.len() <= 1000 && a.iter().all(|x| label(x, 256)))
    }
}

pub(super) fn new_quality(planned: usize) -> Value {
    json!({"planned":planned,"scored":0,"passed":0,"failed":0,"positiveCases":0,"negativeCases":0,
        "counts":{"empty":0,"missing":0,"unexpected":0,"negativeHit":0,"duplicate":0,"rank":0},"cases":[]})
}

fn add(n: &mut Value) {
    *n = json!(n.as_u64().unwrap_or(0) + 1);
}

fn score(report: &mut Value, rule: &Value, results: Vec<&str>) -> Vec<&'static str> {
    let expected = rule["expectedIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<BTreeSet<_>>();
    let seen = results.iter().copied().collect::<BTreeSet<_>>();
    let matched = expected.intersection(&seen).count();
    let unexpected = seen.len() - matched;
    let duplicates = results.len() - seen.len();
    let first = results
        .iter()
        .position(|id| expected.contains(id))
        .map_or(0, |i| i + 1);
    let mut issues = vec![];
    if expected.is_empty() {
        add(&mut report["negativeCases"]);
        if !results.is_empty() {
            issues.push("negativeHit")
        }
    } else {
        add(&mut report["positiveCases"]);
        if results.is_empty() {
            issues.push("empty")
        } else if matched < expected.len() {
            issues.push("missing")
        }
        if unexpected > 0 && rule["allowExtra"] != true {
            issues.push("unexpected")
        }
    }
    if duplicates > 0 {
        issues.push("duplicate")
    }
    if rule["maxFirstRank"]
        .as_f64()
        .is_some_and(|n| first as f64 > n)
    {
        issues.push("rank")
    }
    for issue in &issues {
        add(&mut report["counts"][*issue])
    }
    add(&mut report[if issues.is_empty() {
        "passed"
    } else {
        "failed"
    }]);
    add(&mut report["scored"]);
    let row = json!({"index":report["scored"],"expected":expected.len(),"returned":results.len(),"matched":matched,
        "unexpected":unexpected,"duplicates":duplicates,"firstRank":first,"issues":issues});
    report["cases"]
        .as_array_mut()
        .expect("internal report")
        .push(row);
    issues
}

pub(super) fn score_local(
    report: &mut Value,
    rule: &Value,
    mut items: &Value,
) -> Option<Vec<&'static str>> {
    for part in rule["itemsPath"].as_array()? {
        items = items.get(part.as_str()?)?;
    }
    let list = items.as_array()?;
    if list.len() > 1000 {
        return None;
    }
    let mut values = Vec::with_capacity(list.len());
    for row in list {
        let id = row.get(rule["idField"].as_str()?)?;
        if !label(id, 256) {
            return None;
        }
        values.push(id.as_str()?);
    }
    Some(score(report, rule, values))
}

/// Score up to 500 captured queries in a UTF-8 JSON document. Does no I/O.
pub fn assess_search_quality(data: &[u8]) -> Result<Value, OptionsError> {
    if data.len() > 1 << 20 {
        return Err(OptionsError);
    }
    let plan = decode(data).map_err(|_| OptionsError)?;
    let cases = plan["cases"].as_array().ok_or(OptionsError)?;
    if plan.as_object().is_none_or(|o| o.len() != 1) || cases.is_empty() || cases.len() > 500 {
        return Err(OptionsError);
    }
    let mut report = new_quality(cases.len());
    for c in cases {
        if !valid_rule(c, false) {
            return Err(OptionsError);
        }
        score(
            &mut report,
            c,
            c["resultIds"]
                .as_array()
                .ok_or(OptionsError)?
                .iter()
                .filter_map(Value::as_str)
                .collect(),
        );
    }
    Ok(report)
}

/// Read a local JSON file up to 1 MiB and evaluate its search cases offline.
pub fn read_search_quality(p: &Path) -> Result<Value, OptionsError> {
    let path = p.to_string_lossy();
    if path.starts_with("//")
        || path.starts_with(r"\\")
        || path.contains("://")
        || path.bytes().any(|c| c < 32)
    {
        return Err(OptionsError);
    }
    let meta = p.symlink_metadata().map_err(|_| OptionsError)?;
    if !meta.is_file() || meta.len() > 1 << 20 {
        return Err(OptionsError);
    }
    let mut data = Vec::new();
    fs::File::open(p)
        .map_err(|_| OptionsError)?
        .take((1 << 20) + 1)
        .read_to_end(&mut data)
        .map_err(|_| OptionsError)?;
    if data.len() as u64 != meta.len() {
        return Err(OptionsError);
    }
    assess_search_quality(&data)
}

/// Format case numbers and aggregate results without disclosing the underlying searches.
pub fn format_search_quality(q: &Value) -> String {
    let mut lines = vec![
        format!(
            "Search quality  {} passed, {} failed, {}/{} scored",
            q["passed"], q["failed"], q["scored"], q["planned"]
        ),
        format!(
            "Positive cases  {}  Negative controls  {}",
            q["positiveCases"], q["negativeCases"]
        ),
    ];
    for row in q["cases"].as_array().into_iter().flatten() {
        let issues = row["issues"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>();
        if !issues.is_empty() {
            lines.push(format!("Case {}  {}", row["index"], issues.join(", ")))
        }
    }
    lines.join("\n")
}

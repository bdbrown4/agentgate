use super::{Value, contains, protocol::Tools};
use regex::Regex;
use std::{collections::BTreeSet, sync::LazyLock};

static MENTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(?:responseMode\b[\s"'\x60:=]*(?:to\s+)?["'\x60]?\bcompact\b|compact\b["'\x60]?\s+(?:mode|responses?|results?|output|format|repl(?:y|ies))\b|(?:prefer|use|choose)\s+["'\x60]?compact\b["'\x60]?(?:\s+(?:for|when|unless|to|if)\b|[.,;!]|$))"#).unwrap()
});
static CLAUSE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)[;\r\n]|[.!?](?:\s|$)|,\s*(?:then|and|but)\b").unwrap());
static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[A-Za-z_0-9.-]+").unwrap());

fn offers(tool: &Value) -> bool {
    let mode = &tool["inputSchema"]["properties"]["responseMode"];
    if let Some(kind) = mode.get("type")
        && kind != "string"
        && !contains(kind, "string")
    {
        return false;
    }
    if mode["enum"].is_array() {
        return contains(&mode["enum"], "full") && contains(&mode["enum"], "compact");
    }
    ["oneOf", "anyOf"].iter().any(|key| {
        mode[key].as_array().is_some_and(|opts| {
            ["full", "compact"]
                .iter()
                .all(|choice| opts.iter().any(|v| v["const"] == *choice))
        })
    })
}

pub(super) fn guidance(tools: &Tools, instructions: &str) -> Option<bool> {
    let mut eligible = 0;
    let mut missing = BTreeSet::new();
    for (name, tool) in tools {
        if offers(tool) {
            eligible += 1;
            if !MENTION.is_match(tool["description"].as_str().unwrap_or_default()) {
                missing.insert(name.as_str());
            }
        }
    }
    if eligible == 0 {
        return None;
    }
    if missing.is_empty() {
        return Some(true);
    }
    for clause in CLAUSE.split(instructions) {
        if !MENTION.is_match(clause) {
            continue;
        }
        let mut named = false;
        for word in NAME.find_iter(clause).map(|w| w.as_str()) {
            if tools.contains_key(word) {
                named = true;
                missing.remove(word);
            }
        }
        if missing.is_empty() || (!named && eligible == 1) {
            return Some(true);
        }
    }
    Some(false)
}

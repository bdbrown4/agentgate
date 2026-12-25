use agentgate_connect::gateway::governance::{
    compare_governance_reports, summarize_governance_report,
};
use std::process::ExitCode;
fn run() -> Option<u8> {
    let mut args = std::env::args().skip(2).collect::<Vec<_>>();
    if args.len() == 1 && matches!(args[0].as_str(), "-h" | "--help") {
        println!(
            "governance summary REPORT | governance diff APPROVED CANDIDATE [--json] (local files up to 4 MiB)"
        );
        return Some(0);
    }
    if args.last().is_some_and(|s| s == "--json") {
        args.pop();
    }
    let read = |s: &str| super::local::read_document(s, 4 << 20);
    let doc = match args.as_slice() {
        [a, path] if a == "summary" => summarize_governance_report(&read(path)?),
        [a, source, target] if a == "diff" => {
            compare_governance_reports(&read(source)?, &read(target)?)
        }
        _ => return None,
    }
    .ok()?;
    println!("{doc:#}");
    Some(u8::from(doc["ok"] != true))
}
pub(super) fn main() -> ExitCode {
    ExitCode::from(run().unwrap_or_else(|| {
        eprintln!(
            "Invalid governance evidence. Check local JSON files, schema and deployment labels."
        );
        2
    }))
}

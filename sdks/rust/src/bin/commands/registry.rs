use agentgate_connect::registry::{build_registry_manifest, validate_registry_manifest};
use std::process::ExitCode;
fn run() -> Option<u8> {
    let args = std::env::args().skip(2).collect::<Vec<_>>();
    if args.len() == 1 && matches!(args[0].as_str(), "-h" | "--help") {
        println!(
            "registry export <card.json> | registry validate <server.json> (offline, UTF-8, up to 1 MiB)"
        );
        return Some(0);
    }
    let [action, path] = args.as_slice() else {
        return None;
    };
    if !matches!(action.as_str(), "export" | "validate") {
        return None;
    }
    let doc = super::local::read_document(path, 1 << 20)?;
    let issue = if action == "validate" {
        validate_registry_manifest(&doc)
            .map(|_| println!("server.json passed local validation for the remote-only profile."))
    } else {
        build_registry_manifest(&doc).map(|m| println!("{m:#}"))
    };
    if let Err(problem) = issue {
        eprintln!("agentgate registry: {problem}");
        return Some(1);
    }
    Some(0)
}
pub(super) fn main() -> ExitCode {
    run().unwrap_or_else(||{eprintln!("agentgate registry: expected export or validate and a local UTF-8 JSON file up to 1 MiB.");2}).into()
}

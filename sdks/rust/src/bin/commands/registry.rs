use agentgate_connect::registry::{build_registry_manifest, validate_registry_manifest};
use regex::Regex;
use std::{
    fs::{File, metadata},
    io::Read,
    process::ExitCode,
};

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
    if !matches!(action.as_str(), "export" | "validate")
        || path.is_empty()
        || path.starts_with('-')
        || Regex::new(r"^(?:[\\/]{2}|[a-zA-Z][a-zA-Z0-9+.-]*:)")
            .ok()?
            .is_match(path)
            && !Regex::new(r"^[a-zA-Z]:[\\/]").ok()?.is_match(path)
    {
        return None;
    }
    let info = metadata(path).ok()?;
    if !info.is_file() || info.len() > 1048576 {
        return None;
    }
    let mut data = vec![];
    File::open(path)
        .ok()?
        .take(1048577)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() > 1048576 {
        return None;
    }
    let doc =
        serde_json::from_slice(data.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&data)).ok()?;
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

use agentgate_connect::efficiency::{LIMIT, analyze_tool_result};
use std::{
    fs::{File, metadata},
    io::{self, Read},
    process::ExitCode,
};

fn run() -> Option<u8> {
    let args = std::env::args().skip(2).collect::<Vec<_>>();
    if args.len() == 1 && matches!(args[0].as_str(), "--help" | "-h") {
        println!("efficiency <fixture.json|-> [--json] [--max-bytes N]");
        return Some(0);
    }
    let remote = regex::Regex::new(r"(?i)^(?:[a-z][a-z0-9+.-]*://|[\\/]{2})").ok()?;
    let mut iter = args.iter();
    let (mut json, mut budget, mut path) = (false, None, None);
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--json" if !json => json = true,
            "--max-bytes" if budget.is_none() => {
                let s = iter.next()?;
                if !s.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                budget = Some(s.parse::<u64>().ok()?);
            }
            s if !s.is_empty()
                && path.is_none()
                && (s == "-" || !s.starts_with('-'))
                && !remote.is_match(s) =>
            {
                path = Some(s)
            }
            _ => return None,
        }
    }
    let path = path?;
    let reader: Box<dyn Read> = if path == "-" {
        Box::new(io::stdin())
    } else {
        let info = metadata(path).ok()?;
        if !info.is_file() || info.len() > LIMIT as u64 {
            return None;
        }
        Box::new(File::open(path).ok()?)
    };
    let mut bytes = Vec::new();
    reader.take(LIMIT as u64 + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() > LIMIT {
        return None;
    }
    let raw = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    let value = serde_json::from_slice(raw).ok()?;
    let r = analyze_tool_result(&value, budget).ok()?;
    if json {
        println!("{}", serde_json::to_string(&r).ok()?)
    } else {
        println!(
            "AgentGate efficiency report\n  JSON bytes            {}\n  Estimated tokens      ~{}\n  Repeated objects      {}\n  Repeated image URLs   {}\n  JSON text mirror      {}",
            r.bytes,
            r.estimated_tokens,
            r.repeated_objects,
            r.repeated_image_urls,
            if r.text_mirror { "yes" } else { "no" }
        );
        if let Some(n) = budget {
            println!(
                "  Byte budget           {n} ({})",
                if r.over_budget {
                    "exceeded"
                } else {
                    "within budget"
                }
            )
        }
        if !r.recommendations.is_empty() {
            println!("\nSuggestions");
            for tip in &r.recommendations {
                println!("  - {tip}")
            }
        }
    }
    Some(u8::from(r.over_budget))
}

pub(super) fn main() -> ExitCode {
    match run() {
        Some(code) => ExitCode::from(code),
        None => {
            eprintln!(
                "Expected a readable local UTF-8 JSON fixture within the analysis limits (4 MiB, 100,000 values, depth 64)."
            );
            ExitCode::from(2)
        }
    }
}

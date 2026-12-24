use agentgate_connect::doctor::{BaselineOptions, Doctor};
use clap::{Parser, error::ErrorKind};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::PathBuf,
    process::ExitCode,
};

const LIMIT: u64 = 4 * 1024 * 1024;

#[derive(Parser)]
#[command(
    name = "baseline",
    about = "Capture a private candidate or compare an approved contract without tool calls."
)]
struct Opts {
    #[arg(value_parser=["capture","compare"])]
    mode: String,
    site: String,
    #[arg(long)]
    profile: String,
    #[arg(long)]
    endpoint: Option<String>,
    #[arg(long)]
    header_env: Option<String>,
    #[arg(long, default_value_t = 5000)]
    timeout: u64,
    #[arg(long)]
    out: Option<PathBuf>,
    #[arg(long)]
    against: Option<PathBuf>,
    #[arg(long)]
    json: bool,
}

fn problem(capture: bool, status: &str, reason: &str) -> Value {
    let mut result = json!({"kind":if capture{"agentgate-baseline-capture"}else{"agentgate-baseline-comparison"},
        "schemaVersion":1,"status":status,"reason":reason,"toolCalls":0});
    if !capture {
        result["changes"] = json!([]);
    }
    result
}

async fn run(args: Opts) -> Option<Value> {
    let capture = args.mode == "capture";
    if capture != args.out.is_some()
        || capture == args.against.is_some()
        || !capture && args.endpoint.is_some()
    {
        return None;
    }
    let path = args.out.or(args.against)?;
    let text = path.to_str()?;
    if text.is_empty()
        || Regex::new(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*://|[\\/]{2})|[\x00-\x1f]")
            .ok()?
            .is_match(text)
    {
        return None;
    }
    let doctor = Doctor {
        timeout_ms: args.timeout,
        ..Default::default()
    };
    let mut opts = BaselineOptions {
        profile: args.profile,
        endpoint: args.endpoint,
        ..Default::default()
    };
    if let Some(key) = args.header_env {
        if !Regex::new(r"^[a-zA-Z_][a-zA-Z0-9_]*$").ok()?.is_match(&key) {
            return None;
        }
        let header = std::env::var(key).ok()?;
        let found = Regex::new(r"(?i)^(authorization|x-api-key): *([ -~]+)$")
            .ok()?
            .captures(&header)?;
        opts.headers
            .insert(found[1].to_owned(), found[2].to_owned());
    }
    if capture {
        let doc = match doctor.capture_baseline(&args.site, opts).await {
            Ok(doc) => doc,
            Err(e) => return Some(problem(true, e.status, e.reason)),
        };
        let bytes = serde_json::to_vec_pretty(&doc).ok()?;
        if bytes.len() as u64 > LIMIT {
            return None;
        }
        let mut config = OpenOptions::new();
        config.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            config.mode(0o600);
        }
        let mut file = config.open(path).ok()?;
        file.write_all(&bytes).ok()?;
        file.flush().ok()?;
        Some(
            json!({"kind":"agentgate-baseline-capture","schemaVersion":1,"status":"captured","toolCount":doc["tools"].as_array()?.len(),"toolCalls":0}),
        )
    } else {
        if !path.is_file() {
            return None;
        }
        let file = File::open(path).ok()?;
        let info = file.metadata().ok()?;
        if !info.is_file() || info.len() > LIMIT {
            return None;
        }
        let mut bytes = vec![];
        if file.take(LIMIT + 1).read_to_end(&mut bytes).ok()? as u64 != info.len() {
            return None;
        }
        Some(doctor.compare_baseline(&args.site, &bytes, opts).await)
    }
}
pub(super) async fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let capture = args.get(1).is_some_and(|s| s == "capture");
    let json = args.iter().any(|v| v == "--json");
    let result = match Opts::try_parse_from(args) {
        Ok(opts) => run(opts).await,
        Err(e) if e.kind() == ErrorKind::DisplayHelp => {
            let _ = e.print();
            return ExitCode::SUCCESS;
        }
        _ => None,
    }
    .unwrap_or_else(|| {
        problem(
            capture,
            "inconclusive",
            "invalid options or inaccessible baseline file",
        )
    });
    let status = result["status"].as_str().unwrap_or("inconclusive");
    if json {
        println!("{result}");
    } else if status == "captured" {
        println!(
            "Captured {} tools. Review the private candidate before approval. No tools called.",
            result["toolCount"]
        );
    } else {
        println!(
            "{} - {}",
            status,
            result["reason"].as_str().unwrap_or_default()
        );
        for c in result["changes"].as_array().into_iter().flatten() {
            println!(
                "  {} {}",
                c["tool"].as_str().unwrap_or_default(),
                c["field"].as_str().unwrap_or_default()
            );
        }
    }
    ExitCode::from(match status {
        "captured" | "pass" => 0,
        "inconclusive" => 2,
        _ => 1,
    })
}

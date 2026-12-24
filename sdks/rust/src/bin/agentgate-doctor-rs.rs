#[path = "commands/baseline.rs"]
mod baseline;
#[path = "commands/connect.rs"]
mod connect;
#[path = "commands/efficiency.rs"]
mod efficiency;
#[path = "commands/governance.rs"]
mod governance;
#[path = "commands/local.rs"]
mod local;
#[path = "commands/migration.rs"]
mod migration;
#[path = "commands/registry.rs"]
mod registry;
use agentgate_connect::doctor::{Doctor, OptionsError, Report, SiteOptions, StdioOptions};
use clap::{ArgAction, Parser, error::ErrorKind};
use std::{path::PathBuf, process::ExitCode};

/// Inspect website discovery or a trusted MCP executable. Local cases can have side effects.
#[derive(Parser)]
#[command(version)]
struct Args {
    url: Option<String>,
    #[arg(long)]
    json: bool,
    #[arg(long, default_value_t = 5000)]
    timeout: u64,
    #[arg(long, action = ArgAction::Set, value_delimiter = ',')]
    expect_tools: Vec<String>,
    #[arg(long)]
    stdio: bool,
    #[arg(long)]
    legacy: bool,
    #[arg(long)]
    env: Vec<String>,
    #[arg(long)]
    cases: Option<PathBuf>,
    #[arg(long, action = ArgAction::Set, value_delimiter = ',')]
    allow_tools: Vec<String>,
    #[arg(long)]
    front_door: bool,
    #[arg(long)]
    domain_root: bool,
    #[arg(long)]
    storefront: bool,
    #[arg(long)]
    registry: Option<String>,
    #[arg(long)]
    origin: Option<String>,
    #[arg(long)]
    bearer_env: Option<String>,
    #[arg(long)]
    header: Vec<String>,
    #[arg(long)]
    allow_cross_origin: bool,
    #[arg(long, action = ArgAction::Set, value_delimiter = ',')]
    disable: Vec<String>,
    #[arg(last = true, allow_hyphen_values = true)]
    command: Vec<String>,
}

async fn run(a: Args) -> Result<Report, OptionsError> {
    let doctor = Doctor {
        timeout_ms: a.timeout,
        expect_tools: a.expect_tools,
    };
    if a.stdio {
        if a.url.is_some()
            || a.front_door
            || a.domain_root
            || a.storefront
            || a.registry.is_some()
            || a.origin.is_some()
            || a.bearer_env.is_some()
            || !a.header.is_empty()
            || a.allow_cross_origin
            || !a.disable.is_empty()
        {
            return Err(OptionsError);
        }
        doctor
            .check_stdio(
                &a.command,
                StdioOptions {
                    legacy: a.legacy,
                    cases: a.cases,
                    env: a.env,
                    allow_tools: a.allow_tools,
                },
            )
            .await
    } else {
        if a.legacy
            || !a.command.is_empty()
            || a.cases.is_some()
            || !a.allow_tools.is_empty()
            || !a.env.is_empty()
        {
            return Err(OptionsError);
        }
        let mut opts = SiteOptions {
            front_door: a.front_door,
            storefront: a.storefront,
            domain_root: a.domain_root,
            registry: a.registry,
            origin: a.origin,
            disable: a.disable,
            allow_cross_origin: a.allow_cross_origin,
            ..Default::default()
        };
        if let Some(key) = a.bearer_env {
            let token = std::env::var(key).map_err(|_| OptionsError)?;
            if token.trim().is_empty() {
                return Err(OptionsError);
            }
            opts.headers
                .insert("Authorization".into(), format!("Bearer {token}"));
        }
        for raw in a.header {
            let (k, v) = raw.split_once(':').ok_or(OptionsError)?;
            if opts
                .headers
                .insert(k.trim().to_ascii_lowercase(), v.trim().to_owned())
                .is_some()
            {
                return Err(OptionsError);
            }
        }
        doctor.check(&a.url.ok_or(OptionsError)?, opts).await
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|a| a == "efficiency")
    {
        return efficiency::main();
    }
    if std::env::args_os().nth(1).is_some_and(|a| a == "registry") {
        return registry::main();
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|a| a == "governance")
    {
        return governance::main();
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|a| a == "operations-migrate")
    {
        return migration::main().await;
    }
    if std::env::args_os().nth(1).is_some_and(|a| a == "connect") {
        return connect::main().await;
    }
    if std::env::args_os().nth(1).is_some_and(|a| a == "baseline") {
        return baseline::main().await;
    }
    let args = match Args::try_parse() {
        Ok(a) => a,
        Err(e) if matches!(e.kind(), ErrorKind::DisplayHelp | ErrorKind::DisplayVersion) => {
            let _ = e.print();
            return ExitCode::SUCCESS;
        }
        Err(_) => {
            eprintln!("Invalid Doctor invocation. Use --help.");
            return ExitCode::from(2);
        }
    };
    let json = args.json;
    match run(args).await {
        Ok(r) => {
            if json {
                let Ok(body) = serde_json::to_string(&r) else {
                    return ExitCode::from(2);
                };
                println!("{body}")
            } else {
                for c in &r.checks {
                    println!("{} {} {}", c.status, c.id, c.observed);
                    if let Some(hint) = c.remediation {
                        println!("    {hint}");
                    }
                }
                println!("{} tools listed, {} calls", r.tools.count, r.tool_calls)
            }
            ExitCode::from(r.exit_code())
        }
        Err(e) => {
            eprintln!("{e}. Use --help.");
            ExitCode::from(2)
        }
    }
}

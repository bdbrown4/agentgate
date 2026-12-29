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
#[path = "commands/server.rs"]
mod server;
#[path = "commands/starter.rs"]
mod starter;
use agentgate_connect::doctor::{Doctor, OptionsError, Report, SiteOptions, StdioOptions};
use clap::{ArgAction, Parser, error::ErrorKind};
use std::{path::PathBuf, process::ExitCode};

/// Inspect website discovery or a trusted MCP executable. Local cases can have side effects.
#[derive(Parser)]
#[command(
    name = "agentgate-doctor-rs",
    version,
    after_help = r#"AgentGate Connect commands
  init [dir] [--guided]   Create agentgate.config.json without overwriting an existing file.
  check [dir]             Inspect this starter and its access policies.
  simulate [dir]          Call a public starter on loopback over MCP and A2A.
  serve [dir]             Serve the starter on 127.0.0.1:3000. Accepts --host IP and --port N.
  --portable              Optional on these four commands. Required in the TypeScript CLI to use JSON.
  connect FILE            Serve reviewed MCP, A2A and OpenAPI sources. --validate offline or --check discovery.
  doctor URL              Inspect a website. The doctor prefix is optional. Use --stdio for local MCP.
  --search-quality FILE [--json]   Score recorded search results offline. Makes no calls.
  baseline capture|compare    Capture or compare one caller's tool listing.
  registry export|validate    Prepare local MCP Registry files without submitting.
  governance summary|diff     Inspect private policy reports offline.
  efficiency FILE|-           Measure serialized responses. Add --max-bytes N for CI.
  operations-migrate          Review journal migration. Writes require --apply.
  --version                   Display this package's version."#
)]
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
    let command = std::env::args_os().nth(1);
    let first = command.as_deref().and_then(|v| v.to_str());
    match first {
        Some("init" | "serve" | "check" | "simulate") => return starter::main().await,
        Some("version" | "-v") => {
            println!("agentgate-doctor-rs {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        None if command.is_none() => {
            use clap::CommandFactory;
            eprintln!("{}", Args::command().render_usage());
            return ExitCode::from(2);
        }
        Some("help") => {
            use clap::CommandFactory;
            let _ = Args::command().print_help();
            return ExitCode::SUCCESS;
        }
        _ => {}
    }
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
    let mut flags = std::env::args_os().skip(if first == Some("doctor") { 2 } else { 1 });
    if flags.next().is_some_and(|s| s == "--search-quality") {
        use agentgate_connect::doctor::{format_search_quality, read_search_quality};
        let path = flags.next().map(PathBuf::from);
        let option = flags.next();
        let q = path
            .filter(|p| {
                !p.to_string_lossy().starts_with('-')
                    && flags.next().is_none()
                    && option.as_ref().is_none_or(|s| s == "--json")
            })
            .and_then(|p| read_search_quality(&p).ok());
        let Some(search) = q else {
            eprintln!(
                "Invalid search quality plan. Use --search-quality FILE [--json] with a local JSON file up to 1 MiB."
            );
            return ExitCode::from(2);
        };
        let ok = search["failed"] == 0;
        if option.is_some() {
            println!(
                "{}",
                serde_json::json!({"schemaVersion":1,"tool":"agentgate-doctor","transport":"offline",
                "toolCalls":0,"ok":ok,"assessments":{"searchQuality":search}})
            );
        } else {
            println!("{}", format_search_quality(&search));
        }
        return ExitCode::from(if ok { 0 } else { 1 });
    }
    let parsed = if first == Some("doctor") {
        Args::try_parse_from(
            std::env::args_os()
                .take(1)
                .chain(std::env::args_os().skip(2)),
        )
    } else {
        Args::try_parse()
    };
    let args = match parsed {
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
                println!("{r}")
            }
            ExitCode::from(r.exit_code())
        }
        Err(e) => {
            eprintln!("{e}. Use --help.");
            ExitCode::from(2)
        }
    }
}

use agentgate_connect::{
    operations::OperationJournal,
    state::{SharedStore, StoreResult},
};
use clap::Parser;
use std::{path::PathBuf, process::ExitCode};

const USAGE: &str = "operations-migrate --store sqlite|redis|postgres --to op|legacy [--file PATH | --url-env NAME | --url URL] [--prefix operations:] [--apply]";

#[derive(Parser)]
struct Args {
    #[arg(long, value_parser = ["sqlite", "postgres", "redis"])]
    store: String,
    #[arg(long, value_parser = ["op", "legacy"])]
    to: String,
    #[arg(long, conflicts_with_all = ["url", "url_env"])]
    file: Option<PathBuf>,
    #[arg(long, conflicts_with = "url_env")]
    url: Option<String>,
    #[arg(long)]
    url_env: Option<String>,
    #[arg(long, default_value = "operations:")]
    prefix: String,
    #[arg(long)]
    apply: bool,
}

async fn open(args: &Args) -> StoreResult<SharedStore> {
    if args.prefix.is_empty() {
        return Err("invalid prefix".into());
    }
    if args.store == "sqlite" {
        #[cfg(feature = "state-sqlite")]
        {
            let file = args.file.as_deref().ok_or("missing --file")?;
            let db = rusqlite::Connection::open_with_flags(
                file,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                    | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            return Ok(std::sync::Arc::new(
                agentgate_connect::state::SqliteStore::sqlite(db, "agentgate_state").await?,
            ));
        }
        #[cfg(not(feature = "state-sqlite"))]
        return Err("missing driver".into());
    }
    if args.file.is_some() {
        return Err("unexpected file".into());
    }
    let url = args
        .url
        .clone()
        .or_else(|| args.url_env.as_ref().and_then(|s| std::env::var(s).ok()))
        .ok_or("missing URL")?;
    let parsed = reqwest::Url::parse(&url)?;
    if parsed.host_str().is_none() || parsed.fragment().is_some() {
        return Err("invalid URL".into());
    }
    match (args.store.as_str(), parsed.scheme()) {
        #[cfg(feature = "state-redis")]
        ("redis", "redis" | "rediss") => {
            let client = redis::Client::open(url)?;
            Ok(std::sync::Arc::new(
                agentgate_connect::state::RedisStore::connect(client, "agentgate:").await?,
            ))
        }
        #[cfg(feature = "state-postgres")]
        ("postgres", "postgres" | "postgresql") => {
            let tls = postgres_native_tls::MakeTlsConnector::new(native_tls::TlsConnector::new()?);
            // native-tls verifies certificates and names. tokio-postgres calls the required mode "require".
            let mut address = parsed;
            if address
                .query_pairs()
                .any(|(k, v)| k == "sslmode" && v == "verify-full")
            {
                let params = address
                    .query_pairs()
                    .map(|(k, v)| {
                        if k == "sslmode" && v == "verify-full" {
                            (k.into_owned(), "require".to_owned())
                        } else {
                            (k.into_owned(), v.into_owned())
                        }
                    })
                    .collect::<Vec<_>>();
                address.query_pairs_mut().clear().extend_pairs(params);
            }
            Ok(std::sync::Arc::new(
                agentgate_connect::state::PostgresStore::postgres_with(
                    move || {
                        let address = address.clone();
                        let tls = tls.clone();
                        async move {
                            let (db, connection) =
                                tokio_postgres::connect(address.as_str(), tls).await?;
                            tokio::spawn(connection);
                            Ok(std::sync::Arc::new(db))
                        }
                    },
                    "agentgate_state",
                )
                .await?,
            ))
        }
        _ => Err("invalid URL or missing driver".into()),
    }
}

async fn run(options: Args) -> StoreResult<u8> {
    let mut journal = OperationJournal::new(open(&options).await?);
    journal.prefix = options.prefix;
    let report = journal.migrate(&options.to, options.apply).await?;
    if let Some(invalid) = report["invalid"].as_array() {
        for key in invalid.iter().filter_map(|v| v.as_str()) {
            eprintln!(
                "operations-migrate: skipped malformed journal record {:?}",
                key.chars().take(256).collect::<String>()
            );
        }
    }
    let blocked = report["blocked"].as_array().ok_or("invalid report")?;
    if !blocked.is_empty() {
        let count = |state: &str| blocked.iter().filter(|r| r["state"] == state).count();
        eprintln!("REFUSED: this journal cannot be rolled back to 2.0.1. Nothing was written.");
        eprintln!(
            "{} payment operation(s) were created by this version ({} settled, {} unresolved, {} in flight, {} failed).",
            blocked.len(),
            count("settled"),
            count("unresolved"),
            count("in-flight"),
            count("failed")
        );
        eprintln!(
            "A legacy payment could be captured again. Keep the current version and fix forward."
        );
        return Ok(3);
    }
    let direction = if options.to == "op" {
        "2.0.1 -> op:"
    } else {
        "op: -> 2.0.1"
    };
    let (lead, aux) = if options.apply {
        ("migrated", "")
    } else {
        ("dry run:", "would be ")
    };
    println!(
        "{lead} {} record(s) {aux}copied, {} skipped, direction {direction}",
        report["copied"], report["skipped"]
    );
    if !options.apply {
        println!("nothing written; re-run with --apply once every instance is stopped")
    }
    Ok(0)
}

pub(super) async fn main() -> ExitCode {
    let options = match Args::try_parse_from(std::env::args_os().skip(1)) {
        Ok(a) => a,
        Err(e) if e.kind() == clap::error::ErrorKind::DisplayHelp => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(_) => {
            eprintln!("{USAGE}");
            return ExitCode::FAILURE;
        }
    };
    if !match options.store.as_str() {
        "sqlite" => cfg!(feature = "state-sqlite"),
        "postgres" => cfg!(feature = "state-postgres"),
        _ => cfg!(feature = "state-redis"),
    } {
        eprintln!(
            "operations-migrate: compile with --features state-{} to enable this store.",
            options.store
        );
        return ExitCode::FAILURE;
    }
    if options.store == "sqlite" && !options.file.as_ref().is_some_and(|file| file.is_file()) {
        eprintln!("operations-migrate: --file must identify an existing SQLite database.");
        return ExitCode::FAILURE;
    }
    match run(options).await {
        Ok(n) => n.into(),
        Err(_) => {
            eprintln!(
                "{USAGE}\noperations-migrate: check the selected store, access and connection settings."
            );
            ExitCode::FAILURE
        }
    }
}

use agentgate_connect::standalone::ConnectPlan;
use std::{
    collections::HashSet,
    env,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::Path,
    process::ExitCode,
};
const USAGE: &str = "Expected a configuration path, optional --host IP and --port N, and at most one of --validate or --check.";

async fn run() -> Result<(), String> {
    let mut file = None;
    let mut port = None;
    let mut host = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let mut flags = HashSet::new();
    let mut args = env::args_os().skip(2);
    while let Some(raw) = args.next() {
        let arg = raw.to_str().ok_or(USAGE)?;
        if arg.starts_with('-') && !flags.insert(arg.to_string()) {
            return Err(USAGE.into());
        }
        match arg {
            "--help" | "-h" => {
                println!(
                    "agentgate-doctor-rs connect <config.json> [--validate | --check] [--host IP] [--port N]"
                );
                return Ok(());
            }
            "--host" => {
                host = args
                    .next()
                    .ok_or(USAGE)?
                    .to_str()
                    .ok_or(USAGE)?
                    .parse()
                    .map_err(|_| "Invalid IP address in --host.")?
            }
            "--port" => {
                port = Some(
                    args.next()
                        .ok_or(USAGE)?
                        .to_str()
                        .ok_or(USAGE)?
                        .parse::<u16>()
                        .ok()
                        .filter(|p| *p > 0)
                        .ok_or(USAGE)?,
                )
            }
            "--check" | "--validate" => {}
            name if file.is_none() && !name.starts_with('-') => file = Some(raw),
            _ => return Err(USAGE.into()),
        }
    }
    let offline = flags.contains("--validate");
    if offline && flags.contains("--check") {
        return Err(USAGE.into());
    }
    let plan = ConnectPlan::load(Path::new(&file.ok_or(USAGE)?), offline).map_err(|error| {
        // Only locally generated configuration diagnostics may reach the terminal.
        if error.code == Some(-32602) {
            error.message
        } else {
            "Invalid Connect configuration.".into()
        }
    })?;
    if offline {
        println!("Connect configuration valid. Credentials and upstreams were not checked.");
        return Ok(());
    }
    let endpoint = SocketAddr::new(host, port.unwrap_or(plan.port));
    let gateway = plan.with_listener(endpoint).gateway().await.map_err(
        |_| "Startup failed. Check the selected upstreams, credentials and service contracts.",
    )?;
    if flags.contains("--check") {
        println!("Connect discovery passed. No business tools or API operations called.");
        return Ok(());
    }
    super::server::serve(gateway, endpoint)
        .await
        .map_err(String::from)
}

pub(super) async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => {
            eprintln!("agentgate connect: {reason}");
            ExitCode::FAILURE
        }
    }
}

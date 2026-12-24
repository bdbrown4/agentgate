use agentgate_connect::{AgentGateway, standalone::ConnectPlan};
use std::{
    collections::HashSet,
    env,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::Path,
    process::ExitCode,
};
use tokio::net::TcpListener;

pub(super) async fn serve(gateway: AgentGateway, endpoint: SocketAddr) -> Result<(), ()> {
    let listener = TcpListener::bind(endpoint).await.map_err(|_| ())?;
    println!("AgentGate Connect listening on {endpoint}");
    axum::serve(
        listener,
        gateway
            .router()
            .into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .map_err(|_| ())
}

async fn run() -> Result<(), ()> {
    let mut file = None;
    let mut port = None;
    let mut host = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let mut flags = HashSet::new();
    let mut args = env::args_os().skip(2);
    while let Some(raw) = args.next() {
        let arg = raw.to_str().ok_or(())?;
        if arg.starts_with('-') && !flags.insert(arg.to_string()) {
            return Err(());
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
                    .ok_or(())?
                    .to_str()
                    .ok_or(())?
                    .parse()
                    .map_err(|_| ())?
            }
            "--port" => {
                port = Some(
                    args.next()
                        .ok_or(())?
                        .to_str()
                        .ok_or(())?
                        .parse::<u16>()
                        .ok()
                        .filter(|p| *p > 0)
                        .ok_or(())?,
                )
            }
            "--check" | "--validate" => {}
            name if file.is_none() && !name.starts_with('-') => file = Some(raw),
            _ => return Err(()),
        }
    }
    let offline = flags.contains("--validate");
    if offline && flags.contains("--check") {
        return Err(());
    }
    let plan = ConnectPlan::load(Path::new(&file.ok_or(())?), offline).map_err(|_| ())?;
    if offline {
        println!("Connect configuration valid. Credentials and upstreams were not checked.");
        return Ok(());
    }
    let endpoint = SocketAddr::new(host, port.unwrap_or(plan.port));
    let gateway = plan
        .with_listener(endpoint)
        .gateway()
        .await
        .map_err(|_| ())?;
    if flags.contains("--check") {
        println!("Connect discovery passed. No business tools or API operations called.");
        return Ok(());
    }
    serve(gateway, endpoint).await
}

pub(super) async fn main() -> ExitCode {
    if run().await.is_ok() {
        return ExitCode::SUCCESS;
    }
    eprintln!(
        "agentgate connect: check configuration, selected contracts, service credentials, addresses and listen port."
    );
    ExitCode::FAILURE
}

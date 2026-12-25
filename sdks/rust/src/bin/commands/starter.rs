use agentgate_connect::standalone::PortableStarter;
use clap::Parser;
use reqwest::Client;
use serde_json::{Value, json};
use std::{
    env,
    io::{self, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    process::ExitCode,
    time::Duration,
};
use tokio::net::TcpListener;

#[derive(Parser)]
struct Args {
    command: String,
    #[arg(default_value = ".")]
    directory: PathBuf,
    #[arg(long)]
    portable: bool,
    #[arg(long, short = 'g')]
    guided: bool,
    #[arg(long)]
    port: Option<u16>,
    #[arg(long)]
    host: Option<IpAddr>,
}

fn ask(label: &str, fallback: &str) -> Result<String, ()> {
    if fallback.is_empty() {
        print!("{label}: ");
    } else {
        print!("{label} ({fallback}): ");
    }
    io::stdout().flush().map_err(|_| ())?;
    let mut answer = String::new();
    io::stdin().read_line(&mut answer).map_err(|_| ())?;
    let s = answer.trim();
    Ok(if s.is_empty() {
        fallback.into()
    } else {
        s.to_string()
    })
}
fn create(dir: &Path, path: &Path, guided: bool) -> Result<ExitCode, ()> {
    let mut name = "My Company".to_owned();
    let mut url = "https://example.com".to_owned();
    let mut description = "What we do, in one line.".to_owned();
    let mut auth = "if-set";
    let mut tool = "catalog";
    let mut skill = false;
    if guided {
        name = ask("What is your site or product called?", &name)?;
        url = ask("What is its public URL?", &url)?;
        description = ask("One line describing what agents can do here", "")?;
        auth = if ask("Require an API key for MCP and A2A?", "y")?
            .to_lowercase()
            .starts_with('y')
        {
            "required"
        } else {
            "public"
        };
        tool = match ask("Choose catalog, echo or none", "catalog")?
            .to_lowercase()
            .chars()
            .next()
        {
            Some('e') => "echo",
            Some('n') => "none",
            _ => "catalog",
        };
        skill = ask("Also expose an A2A skill?", "n")?
            .to_lowercase()
            .starts_with('y');
    }
    let catalog = if tool == "catalog" {
        json!([
            {"id":"kettle-01","name":"Stainless kettle","price":34},{"id":"pan-12","name":"12-inch skillet","price":49}
        ])
    } else {
        json!([])
    };
    let doc = json!({"version":1,"site":{"name":name,"url":url,"description":description},
        "auth":auth,"starterTool":tool,"catalog":catalog,"a2aSkill":skill});
    std::fs::create_dir_all(dir).map_err(|_| ())?;
    if PortableStarter::write(path, &doc).is_err() {
        if path.exists() {
            eprintln!("agentgate.config.json already exists, not overwriting.");
            return Ok(ExitCode::FAILURE);
        }
        return Err(());
    }
    println!("Created {}", path.display());
    if auth == "required" {
        println!("Set AGENT_API_KEY before running check.");
    }
    println!("Run agentgate-doctor-rs check in that directory.");
    Ok(ExitCode::SUCCESS)
}

const MODERN: &str = "2026-07-28";
struct Simulation {
    base: String,
    client: Client,
}
impl Simulation {
    async fn rpc(&self, path: &str, method: &str, params: Value) -> Result<Value, ()> {
        let mut req = self
            .client
            .post(format!("{}{path}", self.base))
            .header("accept", "application/json, text/event-stream")
            .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}));
        if method == "server/discover" {
            req = req
                .header("mcp-method", method)
                .header("mcp-protocol-version", MODERN);
        }
        let mut doc = req
            .send()
            .await
            .map_err(|_| ())?
            .error_for_status()
            .map_err(|_| ())?
            .json::<Value>()
            .await
            .map_err(|_| ())?;
        if !doc["result"].is_object() || doc["result"]["isError"] == true {
            return Err(());
        }
        Ok(doc["result"].take())
    }
    async fn check(&self) -> Result<(), ()> {
        println!("simulating {}", self.base);
        self.rpc(
            "/mcp",
            "initialize",
            json!({"protocolVersion":"2025-11-25","capabilities":{},
            "clientInfo":{"name":"agentgate simulate","version":"1"}}),
        )
        .await?;
        println!("ok   MCP initialize");
        let list = self.rpc("/mcp", "tools/list", json!({})).await?;
        let tool = &list["tools"][0];
        let name = tool["name"].as_str().ok_or(())?;
        println!("ok   MCP tools/list");
        let field = tool["inputSchema"]["required"][0].as_str().ok_or(())?;
        let args = json!({(field):"example"});
        let data = self
            .rpc("/mcp", "tools/call", json!({"name":name,"arguments":args}))
            .await?;
        let output = data["content"][0]["text"].as_str().ok_or(())?;
        println!("ok   MCP tools/call {name} {args} - {output:.90}");
        let card = self
            .client
            .get(format!("{}/.well-known/agent-card.json", self.base))
            .send()
            .await
            .map_err(|_| ())?
            .error_for_status()
            .map_err(|_| ())?
            .json::<Value>()
            .await
            .map_err(|_| ())?;
        if card["name"].is_null()
            || card["supportedInterfaces"].is_null() && card["protocolVersion"].is_null()
        {
            return Err(());
        }
        println!("ok   A2A agent card");
        let versions=self.rpc("/mcp","server/discover",json!({"_meta":{
            "io.modelcontextprotocol/protocolVersion":MODERN,"io.modelcontextprotocol/clientCapabilities":{}
        }})).await?;
        if !versions["supportedVersions"]
            .as_array()
            .ok_or(())?
            .iter()
            .any(|v| v == MODERN)
        {
            return Err(());
        }
        println!("ok   MCP {MODERN} server/discover");
        self.rpc(
            "/a2a",
            "message/send",
            json!({"message":{"kind":"message","role":"user","messageId":"starter",
            "parts":[{"kind":"text","text":"Hello from agentgate simulate"}]}}),
        )
        .await?;
        println!("ok   A2A message/send");
        Ok(())
    }
}

async fn simulate(starter: PortableStarter) -> Result<(), ()> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| ())?;
    let endpoint = listener.local_addr().map_err(|_| ())?;
    let gateway = starter.gateway(Some(endpoint)).map_err(|_| ())?;
    let session = Simulation {
        base: format!("http://{endpoint}"),
        client: Client::builder()
            .user_agent(concat!("agentgate/", env!("CARGO_PKG_VERSION")))
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| ())?,
    };
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            gateway
                .router()
                .into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
    });
    let result = session.check().await;
    task.abort();
    let _ = task.await;
    result
}

async fn run(args: Args) -> Result<ExitCode, ()> {
    if args.command != "serve" && (args.host.is_some() || args.port.is_some())
        || args.command != "init" && args.guided
        || args.port == Some(0)
    {
        return Err(());
    }
    let path = args.directory.join("agentgate.config.json");
    if args.command == "init" {
        return create(&args.directory, &path, args.guided);
    }
    let starter = PortableStarter::load(&path, env::var("AGENT_API_KEY").ok()).map_err(|_| ())?;
    if args.command == "simulate" {
        if starter.protected() {
            eprintln!("Simulation is anonymous. Use a public starter for this command.");
            return Ok(ExitCode::FAILURE);
        }
        return simulate(starter).await.map(|_| ExitCode::SUCCESS);
    }
    let (summary, issues) = starter.report();
    let endpoint = SocketAddr::new(
        args.host.unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST)),
        args.port.unwrap_or(3000),
    );
    let gateway = starter
        .gateway((args.command == "serve").then_some(endpoint))
        .map_err(|_| ())?;
    println!("{summary}");
    if args.command == "check" {
        if issues.is_empty() {
            println!("No problems found.");
            return Ok(ExitCode::SUCCESS);
        }
        for problem in issues {
            println!("{problem}");
        }
        return Ok(ExitCode::FAILURE);
    }
    Ok(match super::server::serve(gateway, endpoint).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => {
            eprintln!("agentgate serve: {reason}");
            ExitCode::FAILURE
        }
    })
}

pub(super) async fn main() -> ExitCode {
    match Args::try_parse() {
        Ok(a) => {
            if let Ok(code) = run(a).await {
                return code;
            }
        }
        Err(e) if e.kind() == clap::error::ErrorKind::DisplayHelp => {
            let _ = e.print();
            return ExitCode::SUCCESS;
        }
        Err(_) => {}
    }
    eprintln!(
        "Check the directory, portable declaration, AGENT_API_KEY for protected starters, and listen address."
    );
    ExitCode::FAILURE
}

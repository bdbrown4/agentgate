//! Isolated CLI invocations and in-process gateway requests. Never use a provider.
use agentgate_connect::standalone::PortableStarter;
use axum::{body::Body, http::Request};
use serde_json::json;
use std::{
    fs,
    path::PathBuf,
    process::{Command, Output},
    sync::Arc,
};

struct Folder(PathBuf);

impl Folder {
    fn new() -> Self {
        let path =
            std::env::temp_dir().join(format!("agentgate-standalone-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_agentgate-doctor-rs"))
            .current_dir(&self.0)
            .env_remove("AGENT_API_KEY")
            .env_remove("AGENTGATE_FIXTURE")
            .args(args)
            .output()
            .unwrap()
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        for name in ["agentgate.config.json", "config.json", "orders.json"] {
            let _ = fs::remove_file(self.file(name));
        }
        let _ = fs::remove_dir(&self.0);
    }
}
fn failed_with(out: Output, expected: &str) {
    assert!(!out.status.success());
    let stderr = String::from_utf8(out.stderr).unwrap();
    assert!(stderr.contains(expected), "{stderr:?}");
    assert!(!stderr.contains("private-value"));
    assert!(!stderr.contains("Check the directory"));
}

#[test]
fn missing_target_is_a_usage_error_and_explicit_help_succeeds() {
    let dir = Folder::new();
    let missing = dir.run(&[]);
    assert_eq!(missing.status.code(), Some(2));
    assert!(missing.stdout.is_empty());
    assert!(
        String::from_utf8(missing.stderr)
            .unwrap()
            .contains("Usage:")
    );
    assert_eq!(dir.run(&["doctor"]).status.code(), Some(2));
    for command in ["--help", "help"] {
        let got = dir.run(&[command]);
        assert!(got.status.success());
        assert!(!got.stdout.is_empty());
    }
}

#[test]
fn check_and_init_only_report_the_actual_problem() {
    let dir = Folder::new();
    assert!(dir.run(&["init"]).status.success());
    failed_with(dir.run(&["init"]), "already exists");
    let checked = dir.run(&["check"]);
    assert_eq!(checked.status.code(), Some(1));
    assert!(
        String::from_utf8(checked.stdout)
            .unwrap()
            .contains("placeholder")
    );
    assert!(checked.stderr.is_empty());
    let file = dir.file("agentgate.config.json");
    let mut config: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    config["auth"] = "required".into();
    fs::write(file, config.to_string()).unwrap();
    let simulated = Command::new(env!("CARGO_BIN_EXE_agentgate-doctor-rs"))
        .current_dir(&dir.0)
        .env("AGENT_API_KEY", "private-value")
        .arg("simulate")
        .output()
        .unwrap();
    failed_with(simulated, "Simulation is anonymous");
}

#[test]
fn diagnostics_identify_local_connect_failures_without_echoing_config_or_credentials() {
    let dir = Folder::new();
    let config = dir.file("config.json");
    let run = || dir.run(&["connect", "config.json", "--validate"]);
    failed_with(run(), "regular configuration file");
    fs::write(&config, "{\"private-value\":false,}").unwrap();
    failed_with(run(), "UTF-8 JSON");
    let mut cfg = json!({
        "private-value":true,"version":1,
        "site":{"name":"Store","url":"https://store.example"},
        "openapi":[{"namespace":"orders","url":"https://api.example","tokenEnv":"AGENTGATE_FIXTURE",
        "operations":{"lookup":{"public":true}},"document":"orders.json"}]
    });
    fs::write(&config, cfg.to_string()).unwrap();
    failed_with(run(), "Unknown field");
    cfg.as_object_mut().unwrap().remove("private-value");
    fs::write(config, cfg.to_string()).unwrap();
    failed_with(
        dir.run(&["connect", "config.json", "--check"]),
        "AGENTGATE_FIXTURE",
    );
    fs::write(
        dir.file("orders.json"),
        json!({"openapi":"3.1.0","paths":{}}).to_string(),
    )
    .unwrap();
    failed_with(run(), "Expected exactly one OpenAPI operation for lookup");
}

#[tokio::test]
async fn localhost_alias_is_restricted_to_the_bound_loopback_port() {
    let dir = Folder::new();
    assert!(dir.run(&["init"]).status.success());
    let path = dir.file("agentgate.config.json");
    for (ip, host, origin, status) in [
        (
            "127.0.0.1:8131",
            "localhost:8131",
            "http://localhost:8131",
            200,
        ),
        (
            "127.0.0.1:8131",
            "localhost:8132",
            "http://localhost:8131",
            403,
        ),
        (
            "127.0.0.1:8131",
            "localhost:8131",
            "http://localhost:8132",
            403,
        ),
        ("[::1]:8131", "localhost:8131", "http://localhost:8131", 200),
        (
            "0.0.0.0:8131",
            "localhost:8131",
            "http://localhost:8131",
            403,
        ),
    ] {
        let gateway = Arc::new(
            PortableStarter::load(&path, None)
                .unwrap()
                .gateway(Some(ip.parse().unwrap()))
                .unwrap(),
        );
        let request = Request::post("/mcp")
            .header("host", host)
            .header("origin", origin)
            .header("content-type", "application/json")
            .body(Body::from(
                json!({"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}).to_string(),
            ))
            .unwrap();
        assert_eq!(
            gateway.handle(request).await.status(),
            status,
            "{ip} {host} {origin}"
        );
    }
}

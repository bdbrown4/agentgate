use agentgate_connect::testing::{
    ContractHost, ContractOutcome, ContractRequest, ContractResponse, run_read_only_contract,
};
use async_trait::async_trait;
use reqwest::Client;
use serde_json::{Value, json};
use std::time::Duration;

struct Bakery {
    client: Client,
    origin: String,
    project: bool,
}

#[async_trait]
impl ContractHost for Bakery {
    type Error = reqwest::Error;

    async fn observe(&mut self) -> Result<Value, Self::Error> {
        self.client
            .post(format!("{}/state", self.origin))
            .json(&json!({}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await
    }

    async fn exchange(&mut self, req: ContractRequest) -> Result<ContractResponse, Self::Error> {
        let mut post = self.client.post(format!("{}{}", self.origin, req.path));
        for (key, value) in req.headers {
            post = post.header(key, value);
        }
        let response = post.json(&req.body).send().await?;
        Ok(ContractResponse {
            status: response.status().as_u16(),
            body: response.json().await?,
        })
    }

    async fn web_mcp(&mut self, tool: &str, input: Value) -> Result<ContractOutcome, Self::Error> {
        let reply: Value = self
            .client
            .post(format!("{}/browser", self.origin))
            .json(&json!({"name":tool,"input":input}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(if let Some(e) = reply["toolError"].as_str() {
            ContractOutcome::ToolError(e.to_owned())
        } else {
            ContractOutcome::Data(reply["data"].clone())
        })
    }

    fn project(&mut self, outcome: ContractOutcome) -> Option<Value> {
        match outcome {
            ContractOutcome::Data(data) if !self.project => Some(data),
            ContractOutcome::Data(data) if data["error"] == "insufficient stock" => {
                Some(json!({"unavailable":true}))
            }
            ContractOutcome::Data(data) => data.get("quote").cloned(),
            ContractOutcome::ToolError(text) if self.project && text == "insufficient stock" => {
                Some(json!({"unavailable":true}))
            }
            _ => None,
        }
    }
}

pub async fn run(c: &Value) -> Value {
    let mut host = Bakery {
        client: Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap(),
        origin: format!("http://127.0.0.1:{}", c["port"].as_u64().unwrap()),
        project: c["project"] == true,
    };
    match run_read_only_contract(
        &mut host,
        "quote_cart",
        c["input"].clone(),
        c["expected"].clone(),
    )
    .await
    {
        Ok(routes) => json!(routes),
        Err(e) => json!(e.to_string()),
    }
}

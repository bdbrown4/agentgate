use agentgate_connect::testing::*;
use async_trait::async_trait;
use serde_json::{Value, json};

struct Shop {
    holds: usize,
    observations: usize,
}

#[async_trait]
impl ContractHost for Shop {
    type Error = &'static str;
    async fn observe(&mut self) -> Result<Value, Self::Error> {
        self.observations += 1;
        Ok(json!({"holds":self.holds}))
    }
    async fn exchange(&mut self, _: ContractRequest) -> Result<ContractResponse, Self::Error> {
        self.holds += 1;
        Err("private detail")
    }
    async fn web_mcp(&mut self, _: &str, _: Value) -> Result<ContractOutcome, Self::Error> {
        panic!("must stop after a state change")
    }
}

#[tokio::test]
async fn even_a_failed_exchange_checks_state() {
    let mut shop = Shop {
        holds: 0,
        observations: 0,
    };
    let failure = run_read_only_contract(&mut shop, "quote_cart", json!({}), json!({"total":2000}))
        .await
        .unwrap_err();
    assert_eq!(shop.observations, 2);
    assert_eq!(failure.to_string(), "Read-only contract failed: mcp/state");
}

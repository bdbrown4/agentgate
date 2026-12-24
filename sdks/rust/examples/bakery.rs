//! Run with cargo run --example bakery -- [--source] [port].
use agentgate_connect::{Connect, Policy};
use rmcp::{
    ErrorData,
    handler::server::wrapper::{Json, Parameters},
    tool,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Basket {
    #[schemars(range(min = 1, max = 12))]
    quantity: i32,
    sliced: bool,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Quote {
    total_cents: i32,
    currency: String,
    sliced: bool,
}

#[derive(Serialize, JsonSchema)]
struct Stock {
    available: i32,
}

#[tool(description = "Quote sourdough loaves without reserving stock or taking payment.")]
async fn quote_cart(Parameters(basket): Parameters<Basket>) -> Result<Json<Quote>, ErrorData> {
    if !(1..=12).contains(&basket.quantity) {
        return Err(ErrorData::invalid_params("Expected 1 to 12 loaves", None));
    }
    Ok(Json(Quote {
        total_cents: basket.quantity * 1000,
        currency: "USD".into(),
        sliced: basket.sliced,
    }))
}

#[tool(description = "Report the bakery's sample stock.")]
async fn check_inventory() -> Json<Stock> {
    Json(Stock { available: 12 })
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut service = Connect::new("bakery", "AGENTGATE_BAKERY_TOKEN")?;
    service.add(
        (quote_cart_tool_attr(), quote_cart),
        Policy::public().read_only(),
    )?;
    service.add(
        (check_inventory_tool_attr(), check_inventory),
        Policy::scoped(["inventory:read"]).read_only(),
    )?;
    let mut args = std::env::args().skip(1).peekable();
    let emit = args.next_if(|s| s == "--source").is_some();
    let port = args.next().map(|s| s.parse()).transpose()?.unwrap_or(8001);
    let source = service.source(port)?;
    if emit {
        println!("{}", serde_json::to_string_pretty(&source)?);
        return Ok(());
    }
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    axum::serve(listener, service.into_router()?).await?;
    Ok(())
}

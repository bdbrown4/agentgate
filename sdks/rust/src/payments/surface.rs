use super::{Money, PaymentsEngine, assert_money, engine::field, require_payment_scope};
use crate::{
    gateway::{AgentGateway, GatewayError, GatewayResult, HttpRequest, Principal},
    state::StoreResult,
};
use async_trait::async_trait;
use axum::{
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};

/// A safe client-facing validation problem. All other resolver errors are
/// treated as internal failures and never included verbatim in a response.
#[derive(Debug)]
pub struct PriceError(pub &'static str);
impl std::fmt::Display for PriceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for PriceError {}
fn pricing_problem(e: Box<dyn std::error::Error + Send + Sync>) -> Response {
    if let Some(problem) = e.downcast_ref::<PriceError>() {
        invalid(problem.0)
    } else {
        eprintln!("agentgate payment pricing failed in merchant resolver");
        problem(StatusCode::INTERNAL_SERVER_ERROR, "Internal error")
    }
}

#[async_trait]
pub trait PriceResolver: Send + Sync {
    /// Return the exact total for this quantity in minor units. This simple
    /// surface requires total == price(item, 1) * quantity, without discounts.
    async fn price(&self, item: &str, quantity: u64) -> StoreResult<Money>;
    async fn revision(&self) -> StoreResult<String>;
}
/// Static catalog for a test or an immutable merchant price revision.
pub struct CatalogPrice {
    pub entries: HashMap<String, Money>,
    pub revision: String,
}
#[async_trait]
impl PriceResolver for CatalogPrice {
    async fn price(&self, item: &str, quantity: u64) -> StoreResult<Money> {
        let unit = self.entries.get(item).ok_or(PriceError("Unknown item"))?;
        Money::new(
            unit.minor.checked_mul(quantity).ok_or("amount overflow")?,
            unit.format.clone(),
        )
    }
    async fn revision(&self) -> StoreResult<String> {
        Ok(self.revision.clone())
    }
}
fn respond(status: StatusCode, v: Value) -> Response {
    (
        status,
        [
            ("cache-control", "private, no-store"),
            ("content-type", "application/json; charset=utf-8"),
        ],
        v.to_string(),
    )
        .into_response()
}
fn problem(status: StatusCode, message: &str) -> Response {
    respond(status, json!({"error":message}))
}
fn invalid(message: &str) -> Response {
    problem(StatusCode::BAD_REQUEST, message)
}
fn visible(mut receipt: Value) -> Value {
    if let Some(r) = receipt.as_object_mut() {
        r.remove("principalId");
    }
    receipt
}
fn public(mut v: Value) -> Value {
    if let Some(r) = v.get_mut("receipt") {
        *r = visible(r.take())
    }
    v
}
fn tool_error(message: String) -> Value {
    json!({"content":[{"type":"text","text":message}],"isError":true})
}
fn present(outcome: Value) -> StoreResult<Value> {
    Ok(match field(&outcome, "result") {
        "paid" | "already-paid" => {
            let r = visible(outcome["receipt"].clone());
            let verb = if outcome["result"] == "paid" {
                "Paid"
            } else {
                "Already paid"
            };
            let m = assert_money(&r["total"], false, None)?;
            let message = format!(
                "{verb}: {m} to {}. Receipt {}.",
                field(&r, "payee"),
                field(&r, "supportReference")
            );
            json!({"content":[{"type":"text","text":message}],"_meta":{"org.paymentauth/receipt":r}})
        }
        "needs-approval" => tool_error(format!(
            "Approval required: {} (then retry with the same idempotencyKey). Fingerprint {:.16}.",
            field(&outcome, "approvalUrl"),
            field(&outcome, "fingerprint")
        )),
        "needs-reconcile" => tool_error(format!(
            "Outcome unknown for {}: reconcile before paying again.",
            field(&outcome, "operationId")
        )),
        "declined" => tool_error(format!("Not paid: {}", field(&outcome, "note"))),
        _ => tool_error(format!("Payment failed: {}", field(&outcome, "note"))),
    })
}
/// All entry points bind the same host price, journal, policy, approval gate and budget.
pub struct PaymentsSurface {
    pub engine: Arc<PaymentsEngine>,
    pub merchant: String,
    pub price: Arc<dyn PriceResolver>,
    pub mcp_tool: Option<String>,
}
impl PaymentsSurface {
    pub fn new(
        engine: Arc<PaymentsEngine>,
        merchant: impl Into<String>,
        price: Arc<dyn PriceResolver>,
    ) -> Self {
        Self {
            engine,
            merchant: merchant.into(),
            price,
            mcp_tool: Some("payments__pay".into()),
        }
    }
    pub async fn quote(&self, item: &str, n: u64) -> StoreResult<Value> {
        if !(1..=1000).contains(&n) {
            return Err(PriceError("quantity must be an integer 1-1000").into());
        }
        let unit = self.price.price(item, 1).await?;
        let total = self.price.price(item, n).await?;
        unit.validate(true, None)?;
        total.validate(true, None)?;
        if unit.format != total.format || unit.minor.checked_mul(n) != Some(total.minor) {
            return Err(PriceError(
                "price resolver returned a total that is not unit x quantity (no rounding allowed)",
            )
            .into());
        }
        Ok(json!({"unit":unit,"total":total,"revision":self.price.revision().await?}))
    }
    async fn resolve(&self, b: &Value, mcp: bool) -> StoreResult<Value> {
        let item = field(b, "item");
        let key = field(b, "idempotencyKey");
        if item.trim().is_empty() || key.trim().is_empty() {
            return Err(PriceError("item and idempotencyKey are required").into());
        }
        if key.chars().count() > 255 {
            return Err(PriceError("idempotencyKey cannot exceed 255 characters").into());
        }
        let method = if !mcp && b.get("method").is_some() {
            let name = field(b, "method");
            if name.trim().is_empty() {
                return Err(PriceError("Invalid payment method").into());
            }
            self.engine
                .method(Some(name))
                .map_err(|_| PriceError("Unsupported payment method"))?;
            Some(name)
        } else {
            None
        };
        let n = if b["quantity"].is_null() {
            1
        } else {
            b["quantity"]
                .as_f64()
                .filter(|v| (1.0..=1000.0).contains(v) && v.fract() == 0.0)
                .ok_or(PriceError("quantity must be an integer 1-1000"))? as u64
        };
        let q = self.quote(item, n).await?;
        assert_money(&q["total"], false, None)?;
        let tool = if mcp {
            self.mcp_tool.as_deref().unwrap_or("payments__pay")
        } else {
            "payments__pay"
        };
        Ok(
            json!({"action":"checkout:pay","merchant":self.merchant,"items":[{"id":item,"quantity":n,"unit":q["unit"]}],
 "total":q["total"],"idempotencyKey":key,"method":method,"tool":tool,"description":(!mcp).then(||format!("{n} x {item}"))}),
        )
    }
    async fn serve(
        &self,
        g: &AgentGateway,
        req: &HttpRequest,
        who: &Principal,
        op: &str,
    ) -> StoreResult<Response> {
        use StatusCode as S;
        let needed = match op {
            "quote" => "quote",
            "pay" => "pay",
            _ => "read",
        };
        if let Err(e) = require_payment_scope(&who.scopes, needed) {
            return Ok(problem(S::FORBIDDEN, &e.to_string()));
        }
        let b = if req.method == Method::POST {
            let Some(body) = crate::doctor::decode_object(&req.body) else {
                return Ok(invalid("Expected a JSON body"));
            };
            body
        } else {
            Value::Null
        };
        match op {
            "quote" => {
                let query = url::form_urlencoded::parse(req.uri.query().unwrap_or("").as_bytes());
                let mut args = HashMap::new();
                for (k, v) in query {
                    args.entry(k).or_insert(v);
                }
                let Some(item) = args.get("item").filter(|v| !v.is_empty()) else {
                    return Ok(invalid("item is required"));
                };
                let n = args
                    .get("quantity")
                    .map_or(1, |v| v.parse().unwrap_or_default());
                match self.quote(item, n).await {
                    Ok(mut q) => {
                        q["item"] = json!(item);
                        q["quantity"] = json!(n);
                        q["action"] = "preview".into();
                        Ok(respond(S::OK, q))
                    }
                    Err(e) => Ok(pricing_problem(e)),
                }
            }
            "pay" => {
                let input = match self.resolve(&b, false).await {
                    Ok(v) => v,
                    Err(e) => return Ok(pricing_problem(e)),
                };
                let out = self.engine.pay(who, &input).await?;
                let status = match field(&out, "result") {
                    "paid" | "already-paid" => S::OK,
                    "needs-approval" => S::ACCEPTED,
                    "needs-reconcile" => S::CONFLICT,
                    "declined" => S::FORBIDDEN,
                    _ => S::BAD_GATEWAY,
                };
                g.emit(json!({"type":"tool_call","tool":"payments__pay","agent":who.name,"ok":status==S::OK}));
                Ok(respond(status, public(out)))
            }
            "receipts/*" => {
                let raw = req
                    .uri
                    .path()
                    .strip_prefix(&g.path("/payments/receipts/"))
                    .unwrap_or("")
                    .trim_start_matches('/');
                let Ok(id) = percent_encoding::percent_decode_str(raw).decode_utf8() else {
                    return Ok(invalid("Invalid operationId"));
                };
                if id.is_empty() {
                    return Ok(invalid("operationId is required"));
                }
                let row = self.engine.journal.get(&id, None).await?;
                let receipt = self.engine.receipt(&id).await?;
                if row
                    .as_ref()
                    .or(receipt.as_ref())
                    .is_none_or(|r| r["principalId"] != who.id)
                {
                    return Ok(problem(
                        S::FORBIDDEN,
                        "This receipt belongs to another user",
                    ));
                }
                Ok(match receipt {
                    Some(r) => respond(S::OK, visible(r)),
                    None => problem(S::NOT_FOUND, "No receipt for that operation"),
                })
            }
            _ => {
                let id = field(&b, "operationId");
                if id.trim().is_empty() {
                    return Ok(invalid("operationId is required"));
                }
                let Some(row) = self.engine.journal.get(id, None).await? else {
                    return Ok(problem(S::NOT_FOUND, "Unknown operation"));
                };
                if row["principalId"] != who.id {
                    return Ok(problem(
                        S::FORBIDDEN,
                        "This operation belongs to another user",
                    ));
                }
                let out = self.engine.reconcile(id).await?;
                Ok(respond(
                    if out["result"] == "still-unknown" {
                        S::ACCEPTED
                    } else {
                        S::OK
                    },
                    public(out),
                ))
            }
        }
    }
    /// Mount once at startup. Set mcp_tool to None for HTTP only.
    pub fn mount(self, g: &mut AgentGateway) -> GatewayResult<Arc<Self>> {
        let surface = Arc::new(self);
        for (method, op) in [
            (Method::GET, "quote"),
            (Method::POST, "pay"),
            (Method::GET, "receipts/*"),
            (Method::POST, "reconcile"),
        ] {
            let s = surface.clone();
            g.route(
                method,
                &format!("/payments/{op}"),
                true,
                move |gateway, req, who| {
                    let s = s.clone();
                    async move {
                        s.serve(&gateway, &req, &who, op).await.unwrap_or_else(|_| {
                            problem(StatusCode::INTERNAL_SERVER_ERROR, "Internal error")
                        })
                    }
                },
            )?;
        }
        if let Some(name) = &surface.mcp_tool {
            let s = surface.clone();
            g.tool(json!({"name":name,"description":"Pay for one item through the gateway payment engine (same policy, approval, budget and journal as the HTTP endpoint).","scopes":["payments:pay"],
 "inputSchema":{"type":"object","properties":{"item":{"type":"string"},"quantity":{"type":"number"},"idempotencyKey":{"type":"string","maxLength":255}},"required":["item","idempotencyKey"]}}),move|v,call|{
 let s=s.clone();
 async move{
 if let Err(e)=require_payment_scope(&call.principal.scopes,"pay"){return Ok(tool_error(e.to_string()))}
 let internal=|_:Box<dyn std::error::Error+Send+Sync>|GatewayError::internal("payment unavailable");
 let input=s.resolve(&v,true).await.map_err(internal)?;
 present(s.engine.pay(&call.principal,&input).await.map_err(internal)?).map_err(internal)
 }
 })?;
        }
        Ok(surface)
    }
}

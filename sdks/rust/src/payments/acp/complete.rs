//! Recovery uses the payment journal. A checkout lock alone does not establish dispatch.
use super::{
    AcpSurface, AcpTokenInput, CheckoutChanged, MAX_RECORD, Reply, SessionEdit, epoch, error, ok,
    renewal, total, view,
};
use crate::{
    gateway::{AgentGateway, Principal},
    payments::{Money, budget::stamp, engine::field},
    state::StoreResult,
};
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::panic::AssertUnwindSafe;

const COMPLETION_TOOL: &str = "acp__checkout_complete";

// Borrow secrets from the request. Only an opaque redemption reference
// may outlive this attempt in the checkout record.
struct Credentials<'a> {
    handler_id: &'a str,
    token: &'a str,
    method: String,
}

struct CheckoutAttempt<'a> {
    caller: &'a Principal,
    credentials: Credentials<'a>,
    amount: Money,
    previous: String,
    key: String,
}

impl CheckoutAttempt<'_> {
    fn recovering(&self) -> bool {
        self.previous == "complete_in_progress"
    }

    fn token_input<'a>(&'a self, session: &'a Value) -> AcpTokenInput<'a> {
        AcpTokenInput {
            handler_id: self.credentials.handler_id,
            token: self.credentials.token,
            principal_id: &self.caller.id,
            amount: &self.amount,
            session,
        }
    }
}

fn log_merchant(rec: &Value, operation: &str, stage: &str, error: &str, token: &str) {
    // Operator logs carry context. Responses stay generic and logs never
    // need a payment credential or a shopper's full request.
    let detail = error.replace(token, "[credential]");
    eprintln!(
        "agentgate ACP {stage} session={} operation={} failed: {:?}",
        field(&rec["session"], "id"),
        operation,
        detail.chars().take(512).collect::<String>()
    );
}

#[derive(PartialEq, Eq)]
enum AttemptState {
    Unpaid,
    Failed,
    PossiblyDispatched,
}

// Cancelling a running operation cannot undo a provider call. Keep the same
// attempt key until the provider confirms what happened.
fn attempt_state(row: Option<&Value>) -> AttemptState {
    let Some(row) = row else {
        return AttemptState::Unpaid;
    };
    if row["tool"] != COMPLETION_TOOL {
        return AttemptState::PossiblyDispatched;
    }
    match field(row, "status") {
        "pending" => AttemptState::Unpaid,
        "failed" => AttemptState::Failed,
        "cancelled" if row["cancelledFrom"] != "running" => AttemptState::Failed,
        "reconciled" if row["reconciledAs"] == "failed" => AttemptState::Failed,
        _ => AttemptState::PossiblyDispatched,
    }
}

fn advance_attempt(rec: &mut Value) -> StoreResult<()> {
    rec["paymentAttempt"] = json!(
        rec["paymentAttempt"]
            .as_u64()
            .unwrap_or(0)
            .checked_add(1)
            .ok_or("too many payment attempts")?
    );
    Ok(())
}

fn payment_key(rec: &Value) -> String {
    let id = field(&rec["session"], "id");
    let revision = &rec["revision"];
    let attempt = rec["paymentAttempt"].as_u64().unwrap_or(0);
    if attempt == 0 {
        format!("acp:{id}:r{revision}")
    } else {
        format!("acp:{id}:r{revision}:a{attempt}")
    }
}

impl AcpSurface {
    pub(super) async fn complete(
        &self,
        gateway: &AgentGateway,
        caller: &Principal,
        edit: &mut SessionEdit<'_>,
        body: &Value,
    ) -> StoreResult<Reply> {
        let rec = &mut edit.record;
        let previous = field(&rec["session"], "status").to_owned();
        match previous.as_str() {
            "completed" => return Ok(ok(rec)),
            "canceled" => return Ok(error(409, "session_canceled", "The checkout was canceled")),
            _ => {}
        }
        let credentials = match self.credentials(&body["payment_data"]) {
            Ok(value) => value,
            Err(reply) => return Ok(reply),
        };
        if let Some(buyer) = body.get("buyer") {
            if !buyer.is_object()
                || (previous == "complete_in_progress" && buyer != &rec["session"]["buyer"])
            {
                return Ok(error(
                    400,
                    "invalid_buyer",
                    "Buyer information is invalid for this checkout",
                ));
            }
            rec["session"]["buyer"] = buyer.clone();
        }
        let mandates = match self.read_mandates(rec, &body["mandates"]) {
            Ok(value) => value,
            Err(reply) => return Ok(reply),
        };
        let attempt = CheckoutAttempt {
            caller,
            credentials,
            amount: Money::new(total(&rec["session"])?, self.format()?)?,
            previous,
            key: payment_key(rec),
        };
        if rec["redemption"].is_null()
            && self
                .merchant
                .validate_token(attempt.token_input(&rec["session"]))
                .await
                .is_err()
        {
            return Ok(error(
                400,
                "invalid_payment_token",
                "The payment token is invalid for this checkout",
            ));
        }

        let input = self.payment_input(rec, &attempt, mandates)?;
        if attempt.recovering()
            && (self.now)() >= epoch(&rec["session"])?
            && self.prior_attempt(&attempt).await? != AttemptState::PossiblyDispatched
        {
            rec["session"]["status"] = json!("expired");
            edit.save().await?;
            return Ok(error(
                409,
                "session_expired",
                "The checkout expired before payment",
            ));
        }
        renewal(rec, "complete_in_progress", stamp((self.now)())?);
        if serde_json::to_vec(rec)?.len() > MAX_RECORD {
            return Ok(error(
                400,
                "invalid_checkout",
                "Checkout record is too large",
            ));
        }
        edit.save().await?;

        let result = AssertUnwindSafe(self.engine.pay_checked(caller, &input, edit.check()))
            .catch_unwind()
            .await;
        let outcome = match result {
            Ok(Ok(out)) => out,
            Ok(Err(error)) if error.is::<CheckoutChanged>() => return Err(error),
            Ok(Err(error)) => return self.payment_error(edit, &attempt, &error.to_string()).await,
            Err(_) => {
                return self
                    .payment_error(edit, &attempt, "payment callback panicked")
                    .await;
            }
        };
        self.apply_outcome(gateway, edit, &attempt, &outcome).await
    }

    fn credentials<'a>(&self, data: &'a Value) -> Result<Credentials<'a>, Reply> {
        let handler_id = field(data, "handler_id");
        let alias = data.get("token");
        // The legacy credential is valid only when no instrument was sent.
        // An incomplete instrument must never silently select another token.
        let token = match data.get("instrument") {
            None => alias,
            Some(instrument) => {
                let token = instrument.pointer("/credential/token");
                if token.is_some() && alias.is_some() && token != alias {
                    return Err(error(
                        400,
                        "invalid_payment_token",
                        "Conflicting payment credentials",
                    )
                    .param("$.payment_data"));
                }
                token
            }
        }
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty())
        .unwrap_or("");
        if handler_id.is_empty() || token.is_empty() {
            return Err(error(
                400,
                "missing_payment_data",
                "payment_data with handler_id and token is required",
            )
            .param("$.payment_data"));
        }
        let Some(handler) = self
            .merchant
            .handlers()
            .into_iter()
            .find(|h| h["id"] == handler_id)
        else {
            return Err(error(400, "unsupported_handler", "Unknown payment handler"));
        };
        let method = match self.method.as_ref() {
            Some(map) => map(&handler),
            None => Some(handler_id.to_owned()),
        };
        let Some(method) =
            method.filter(|s| !s.trim().is_empty() && self.engine.method(Some(s)).is_ok())
        else {
            return Err(error(
                400,
                "unsupported_handler",
                "No payment method is configured for this handler",
            ));
        };
        Ok(Credentials {
            handler_id,
            token,
            method,
        })
    }

    fn read_mandates(&self, rec: &Value, wire: &Value) -> Result<Option<Value>, Reply> {
        let mut mandates = None;
        if wire["checkout"].is_string() && wire["payment"].is_string() {
            if !rec["checkoutJwt"].is_string() {
                return Err(error(
                    500,
                    "checkout_not_signed",
                    "The merchant has no signed checkout",
                ));
            }
            if wire
                .get("checkout_jwt")
                .is_some_and(|v| v != &rec["checkoutJwt"])
            {
                return Err(error(
                    400,
                    "checkout_mismatch",
                    "The mandates are bound to a different checkout",
                ));
            }
            let mut pair = json!({
                "checkout": wire["checkout"],
                "payment": wire["payment"],
                "checkoutJwt": rec["checkoutJwt"],
            });
            for (k, key) in [
                ("open_checkout", "openCheckout"),
                ("open_payment", "openPayment"),
            ] {
                if wire[k].is_array() {
                    pair[key] = wire[k].clone()
                }
            }
            mandates = Some(pair);
        } else if self.require_ap2 || self.engine.ap2.is_some() {
            return Err(error(
                400,
                "ap2_mandate_required",
                "This merchant requires AP2 Checkout and Payment Mandates",
            )
            .param("$.mandates"));
        }
        Ok(mandates)
    }

    fn payment_input(
        &self,
        rec: &Value,
        attempt: &CheckoutAttempt<'_>,
        mandates: Option<Value>,
    ) -> StoreResult<Value> {
        let session = &rec["session"];
        let id = field(session, "id");
        let revision = &rec["revision"];
        let mut items = vec![];
        for line in session["line_items"].as_array().ok_or("missing items")? {
            let unit = Money::new(
                line["unit_amount"].as_u64().ok_or("invalid price")?,
                self.format()?,
            )?;
            items.push(json!({
                "id": line["id"],
                "quantity": line["quantity"],
                "unit": unit,
            }));
        }
        let mut input = json!({
            "action": "checkout:complete",
            "merchant": self.merchant.name(),
            "items": items,
            "total": attempt.amount,
            "idempotencyKey": attempt.key,
            "method": attempt.credentials.method,
            "tool": COMPLETION_TOOL,
            "description": format!("ACP checkout {id} revision {revision}"),
        });
        if let Some(pair) = mandates {
            input["mandates"] = pair;
        }
        Ok(input)
    }

    async fn prior_attempt(&self, attempt: &CheckoutAttempt<'_>) -> StoreResult<AttemptState> {
        let row = self.engine.attempt(attempt.caller, &attempt.key).await?;
        Ok(attempt_state(row.as_ref()))
    }

    async fn payment_error(
        &self,
        edit: &mut SessionEdit<'_>,
        attempt: &CheckoutAttempt<'_>,
        message: &str,
    ) -> StoreResult<Reply> {
        let rec = &mut edit.record;
        log_merchant(
            rec,
            &attempt.key,
            "payment",
            message,
            attempt.credentials.token,
        );
        let state = self.prior_attempt(attempt).await?;
        if state != AttemptState::PossiblyDispatched {
            if state == AttemptState::Failed {
                advance_attempt(rec)?;
            }
            renewal(
                rec,
                if attempt.recovering() {
                    "ready_for_payment"
                } else {
                    &attempt.previous
                },
                stamp((self.now)())?,
            );
            edit.save().await?;
        }
        Ok(error(
            502,
            "payment_engine_error",
            "The payment could not be processed",
        ))
    }

    async fn mark(
        &self,
        edit: &mut SessionEdit<'_>,
        status: &str,
        code: &str,
        message: &str,
    ) -> StoreResult<()> {
        let rec = &mut edit.record;
        let mut line = json!({
            "type": "error",
            "code": code,
            "content_type": "plain",
            "content": message,
        });
        if code == "approval_required" {
            line["resolution"] = json!("requires_buyer_review")
        }
        renewal(rec, status, stamp((self.now)())?);
        rec["session"]["messages"] = json!([line]);
        edit.save().await
    }

    async fn apply_outcome(
        &self,
        gateway: &AgentGateway,
        edit: &mut SessionEdit<'_>,
        attempt: &CheckoutAttempt<'_>,
        out: &Value,
    ) -> StoreResult<Reply> {
        let note = field(out, "note");
        match field(out, "result") {
            "needs-approval" => {
                let url = field(out, "approvalUrl");
                edit.record["session"]["links"] = json!([]);
                let status = if attempt.recovering() {
                    "complete_in_progress"
                } else {
                    "pending_approval"
                };
                let message = format!(
                    "A human must approve this payment at {url} - then retry complete with the same Idempotency-Key."
                );
                self.mark(edit, status, "approval_required", &message)
                    .await?;
                return Ok(Reply::new(202, view(&edit.record)).header("Location", url));
            }
            "needs-reconcile" => {
                let op = field(out, "operationId");
                let message = format!(
                    "The payment outcome is unknown (operation {op}). It will be reconciled before any new payment; do not pay again."
                );
                self.mark(
                    edit,
                    "complete_in_progress",
                    "intervention_required",
                    &message,
                )
                .await?;
                return Ok(Reply::new(409, view(&edit.record)));
            }
            "declined" => {
                let definitive = self.prior_attempt(attempt).await? == AttemptState::Failed;
                if definitive {
                    advance_attempt(&mut edit.record)?;
                }
                self.mark(
                    edit,
                    if attempt.recovering() && !definitive {
                        "complete_in_progress"
                    } else {
                        "ready_for_payment"
                    },
                    "payment_declined",
                    note,
                )
                .await?;
                return Ok(if note.starts_with("AP2:") {
                    error(400, "ap2_mandate_rejected", note)
                } else {
                    error(402, "payment_declined", note)
                });
            }
            "failed" => {
                if out["definitive"] == true {
                    advance_attempt(&mut edit.record)?;
                }
                self.mark(edit, "ready_for_payment", "invalid", note)
                    .await?;
                return Ok(error(502, "payment_failed", note));
            }
            "paid" | "already-paid" => {}
            _ => return Err("unknown payment state".into()),
        }
        if out["receipt"]["status"] == "refunded" {
            self.mark(
                edit,
                "canceled",
                "payment_declined",
                "The payment was refunded. No order will be created.",
            )
            .await?;
            return Ok(error(
                409,
                "payment_refunded",
                "The payment was refunded. No order was created.",
            ));
        }
        if out["receipt"]["total"] != json!(attempt.amount) {
            self.mark(
                edit,
                "complete_in_progress",
                "intervention_required",
                "The payment amount does not match the checkout total. Reconcile before fulfilling this order. Do not pay again.",
            ).await?;
            return Ok(Reply::new(409, view(&edit.record)));
        }
        let op = out["receipt"]["operationId"]
            .as_str()
            .ok_or("missing operation")?;
        self.fulfill(gateway, edit, attempt, op).await
    }

    async fn fulfill(
        &self,
        gateway: &AgentGateway,
        edit: &mut SessionEdit<'_>,
        attempt: &CheckoutAttempt<'_>,
        op: &str,
    ) -> StoreResult<Reply> {
        if edit.record["redemption"].is_null() {
            edit.check().await?;
            let rec = &mut edit.record;
            let reference = self
                .merchant
                .redeem_token(attempt.token_input(&rec["session"]))
                .await;
            if let Err(e) = &reference {
                log_merchant(
                    rec,
                    op,
                    "token redemption",
                    &e.to_string(),
                    attempt.credentials.token,
                )
            }
            let Some(value) = reference.ok().filter(|s| !s.is_empty()) else {
                let message = format!(
                    "Payment succeeded ({op}) but the payment token could not be redeemed. Retry complete to recover."
                );
                self.mark(
                    edit,
                    "complete_in_progress",
                    "intervention_required",
                    &message,
                )
                .await?;
                return Ok(error(
                    500,
                    "redemption_failed",
                    "The payment token could not be redeemed",
                ));
            };
            rec["redemption"] = json!({"reference":value});
            edit.save().await?;
        }
        if !edit.record["order"].is_object() {
            edit.check().await?;
            let rec = &mut edit.record;
            let order = self
                .merchant
                .create_order(&rec["session"], field(&rec["redemption"], "reference"), op)
                .await;
            if let Err(e) = &order {
                log_merchant(
                    rec,
                    op,
                    "order creation",
                    &e.to_string(),
                    attempt.credentials.token,
                )
            }
            let Some(v) = order.ok().filter(|o| !field(o, "id").is_empty()) else {
                let message = format!(
                    "Payment succeeded ({op}) but the order could not be created. Recover with the same Idempotency-Key."
                );
                self.mark(
                    edit,
                    "complete_in_progress",
                    "intervention_required",
                    &message,
                )
                .await?;
                return Ok(error(500, "order_failed", "The order could not be created"));
            };
            rec["order"] = v;
        }
        let rec = &mut edit.record;
        renewal(rec, "completed", stamp((self.now)())?);
        rec["session"]["links"] = json!([]);
        rec["session"]["messages"] = json!([]);
        edit.save().await?;
        gateway.emit(json!({
            "type": "tool_call",
            "tool": COMPLETION_TOOL,
            "agent": attempt.caller.name,
            "ok": true,
        }));
        Ok(ok(&edit.record))
    }
}

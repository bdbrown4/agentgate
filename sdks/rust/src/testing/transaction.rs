use super::record;
use async_trait::async_trait;
use futures_util::future::join_all;
use serde_json::Value;
use std::fmt;

/// Only confirmed business outcomes belong here. Report transport errors separately.
pub struct TransactionReply {
    pub status: String,
    pub reference: String,
}

/// The host provides isolated adapters, independent observations and deadlines.
#[async_trait]
pub trait TransactionHost: Sync {
    type Error: Send;
    async fn invoke(
        &self,
        route: &str,
        step: &'static str,
    ) -> Result<TransactionReply, Self::Error>;
    async fn observe(&self) -> Result<Value, Self::Error>;
    /// Called only in the recovery scenario. Keep the durable store and replace the workers.
    async fn restart(&self) -> Result<(), Self::Error>;
}

/// One fresh purchase. Only success needs a reference and only recovery uses uncertain.
pub struct TransactionContract<'a> {
    pub routes: &'a [&'a str],
    pub scenario: &'a str,
    pub before: Value,
    pub after: Value,
    pub reference: &'a str,
    pub uncertain: Option<Value>,
}

/// Fixed labels only. No adapter data is returned in the error.
#[derive(Debug, PartialEq, Eq)]
pub struct TransactionContractFailure {
    pub step: &'static str,
    pub stage: &'static str,
}

impl fmt::Display for TransactionContractFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Transaction contract failed: {}/{}",
            self.step, self.stage
        )
    }
}
impl std::error::Error for TransactionContractFailure {}

fn failure(step: &'static str, stage: &'static str) -> TransactionContractFailure {
    TransactionContractFailure { step, stage }
}

async fn check(
    host: &impl TransactionHost,
    step: &'static str,
    expected: &Value,
) -> Result<(), TransactionContractFailure> {
    let actual = host
        .observe()
        .await
        .ok()
        .and_then(|v| record(v, true))
        .ok_or_else(|| failure(step, "observe"))?;
    if &actual != expected {
        return Err(failure(step, "state"));
    }
    Ok(())
}

async fn call(
    host: &impl TransactionHost,
    step: &'static str,
    targets: &[&str],
    expected: &Value,
    status: &str,
    reference: &str,
) -> Result<(), TransactionContractFailure> {
    let results = join_all(targets.iter().map(|r| host.invoke(r, step))).await;
    check(host, step, expected).await?;
    if results.iter().any(Result::is_err) {
        return Err(failure(step, "invoke"));
    }
    let mut settled = false;
    for reply in results.into_iter().flatten() {
        if reply.reference
            != if reply.status == "succeeded" {
                reference
            } else {
                ""
            }
        {
            return Err(failure(step, "response"));
        }
        if status == "pending" {
            if !matches!(reply.status.as_str(), "running" | "unknown") {
                return Err(failure(step, "response"));
            }
        } else if reply.status == status {
            settled = true;
        } else if targets.len() < 2 || reply.status != "running" {
            return Err(failure(step, "response"));
        }
    }
    if status != "pending" && !settled {
        return Err(failure(step, "response"));
    }
    Ok(())
}

/// Run a race, recovery, failed or cancelled transaction. Use disposable adapters only.
/// This performs real writes against the supplied fixture and cannot undo the effects.
pub async fn run_transaction_contract<'a>(
    test: TransactionContract<'a>,
    host: &impl TransactionHost,
) -> Result<Vec<&'a str>, TransactionContractFailure> {
    let setup = || failure("setup", "setup");
    let names = test.routes;
    if !(2..=16).contains(&names.len())
        || names.iter().enumerate().any(|(i, r)| {
            !(1..=64).contains(&r.len())
                || !r
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
                || names[..i].contains(r)
        })
    {
        return Err(setup());
    }
    let before = record(test.before, true).ok_or_else(setup)?;
    let after = record(test.after, true).ok_or_else(setup)?;
    let reference = test.reference;
    let terminal = match test.scenario {
        "race" | "recovery"
            if (1..=256).contains(&reference.len())
                && reference.bytes().all(|c| c.is_ascii_graphic())
                && before != after =>
        {
            "succeeded"
        }
        "failed" | "cancelled" if reference.is_empty() => test.scenario,
        _ => return Err(setup()),
    };
    let lost = if test.scenario == "recovery" {
        Some(
            test.uncertain
                .and_then(|v| record(v, true))
                .filter(|v| v != &before)
                .ok_or_else(setup)?,
        )
    } else {
        None
    };
    check(host, "setup", &before).await?;
    for r in names {
        call(host, "denied", &[r], &before, "forbidden", reference).await?;
    }
    if let Some(lost) = lost {
        call(host, "execute", &names[..1], &lost, "pending", reference).await?;
        let restart = host.restart().await;
        check(host, "restart", &lost).await?;
        restart.map_err(|_| failure("restart", "invoke"))?;
        for r in &names[1..] {
            call(host, "retry", &[r], &lost, "pending", reference).await?;
        }
        call(
            host,
            "recover",
            &names[1..2],
            &after,
            "succeeded",
            reference,
        )
        .await?;
    } else {
        let targets = if test.scenario == "race" {
            names
        } else {
            &names[..1]
        };
        call(host, "execute", targets, &after, terminal, reference).await?;
    }
    for r in names {
        for (step, status) in [
            ("retry", terminal),
            ("altered", "conflict"),
            ("denied", "forbidden"),
        ] {
            call(host, step, &[r], &after, status, reference).await?;
        }
    }
    Ok(names.to_vec())
}

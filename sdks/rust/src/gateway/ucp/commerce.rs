use super::*;
use crate::operations::hash_arguments;
use chrono::{DateTime, Utc};
use futures_util::future::Shared;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone)]
pub struct UcpRequest {
    pub operation: String,
    pub platform: String,
    pub transport: &'static str,
    pub method: Method,
    pub url: String,
    pub headers: HeaderMap,
    pub raw_body: Bytes,
    pub body: Value,
    pub id: Option<String>,
    pub idempotency_key: Option<String>,
    pub principal: Option<String>,
    pub approved_checkout: Option<Value>,
    pub(super) cancellation: CancellationToken,
}
impl UcpRequest {
    pub fn cancellation(&self) -> &CancellationToken {
        &self.cancellation
    }
    fn unchanged(&self, o: &Self) -> bool {
        self.operation == o.operation
            && self.platform == o.platform
            && self.transport == o.transport
            && self.id == o.id
            && self.method == o.method
            && self.url == o.url
            && self.headers == o.headers
            && self.raw_body == o.raw_body
            && self.body == o.body
            && self.principal == o.principal
            && self.idempotency_key == o.idempotency_key
            && self.approved_checkout == o.approved_checkout
    }
    fn active(&self) -> UcpResult<()> {
        check(!self.cancellation.is_cancelled())
    }
}

pub type UcpHandler = Arc<dyn Fn(UcpRequest) -> BoxFuture<'static, UcpResult> + Send + Sync>;
pub type UcpAuthorize = Arc<
    dyn for<'a> Fn(&'a mut UcpRequest) -> BoxFuture<'a, UcpResult<Option<String>>> + Send + Sync,
>;
pub type UcpConsent = Arc<
    dyn for<'a> Fn(&'a mut UcpRequest, &'a mut Value) -> BoxFuture<'a, UcpResult<bool>>
        + Send
        + Sync,
>;
pub type UcpRun = Arc<dyn Fn() -> BoxFuture<'static, UcpResult> + Send + Sync>;
pub type UcpJournal = Arc<dyn Fn(Value, UcpRun) -> BoxFuture<'static, UcpResult> + Send + Sync>;
#[derive(Default, Clone)]
pub struct UcpResource {
    pub create: Option<UcpHandler>,
    pub get: Option<UcpHandler>,
    pub update: Option<UcpHandler>,
    pub cancel: Option<UcpHandler>,
    pub complete: Option<UcpHandler>,
}
#[derive(Default)]
pub struct UcpCommerce {
    pub authorize: Option<UcpAuthorize>,
    pub execute_once: Option<UcpJournal>,
    pub approve_completion: Option<UcpConsent>,
    pub cart: Option<UcpResource>,
    pub checkout: Option<UcpResource>,
    pub order: Option<UcpResource>,
}

#[derive(Clone)]
pub(super) struct Merchant {
    authorize: UcpAuthorize,
    journal: Option<UcpJournal>,
    consent: Option<UcpConsent>,
    pub(super) callbacks: HashMap<String, UcpHandler>,
    handoff: bool,
}
fn check(ok: bool) -> UcpResult<()> {
    if ok {
        Ok(())
    } else {
        Err(UcpError::internal())
    }
}
static LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i:(^|[_-])url)$|(?:Url|URL)$").unwrap());
fn public(v: &Value, depth: usize, card: bool, local: Option<&Url>) -> UcpResult<()> {
    check(depth <= 48)?;
    if let Some(xs) = v.as_array() {
        for item in xs {
            public(item, depth + 1, card, None)?
        }
    }
    if let Some(obj) = v.as_object() {
        for (name, item) in obj {
            let key = name
                .to_lowercase()
                .chars()
                .filter(|c| !c.is_whitespace() && !matches!(c, '_' | '.' | '-'))
                .collect::<String>();
            check(
                !(rows(&BUNDLE["privateFields"]).iter().any(|s| s == &key)
                    || key == "number" && (card || v["type"] == "card")),
            )?;
            if LINK.is_match(name) {
                // HTTP is only permitted on the configured loopback origin, and
                // only for the top-level handoff or escalation target.
                let origin = local.filter(|_| depth == 0 && name == "continue_url");
                check(secure(item, None, origin))?
            }
            public(
                item,
                depth + 1,
                matches!(key.as_str(), "card" | "creditcard"),
                None,
            )?;
        }
    }
    Ok(())
}
fn result(data: Value, schema: &Value, ctx: &UcpRequest, allowed: &HashSet<String>) -> UcpResult {
    check(
        schema::validate(schema, &data, false).is_ok()
            && ctx.id.as_ref().is_none_or(|id| data["id"] == *id),
    )?;
    let request_url = Url::parse(&ctx.url).map_err(|_| UcpError::internal())?;
    public(&data, 0, false, Some(&request_url))?;
    for item in rows(&data["payment"]["instruments"]) {
        check(allowed.contains(str_field(item, "handler_id")))?
    }
    if let Some(s) = data["continue_url"].as_str() {
        let destination = Url::parse(s).map_err(|_| UcpError::internal())?;
        check(destination.origin() == request_url.origin())?
    }
    let mut ids = HashSet::new();
    for line in rows(&data["line_items"]) {
        check(ids.insert(str_field(line, "id")))?;
        let q = &line["quantity"];
        if q.is_object() {
            let n = q["total"].as_f64().ok_or_else(UcpError::internal)?;
            let k = q["fulfilled"].as_f64().ok_or_else(UcpError::internal)?;
            let status = if n == 0. {
                "removed"
            } else if k == n {
                "fulfilled"
            } else if k > 0. {
                "partial"
            } else {
                "processing"
            };
            check(k <= n && line["status"] == status)?
        }
    }
    let mut totals = rows(&data["totals"])
        .iter()
        .filter(|t| t["type"] == "total");
    check(
        totals
            .next()
            .and_then(|t| t["amount"].as_f64())
            .is_some_and(|n| n >= 0.)
            && totals.next().is_none(),
    )?;
    let status = str_field(&data, "status");
    check(status != "requires_escalation" || member(&data, "continue_url"))?;
    check((status == "completed") == member(&data, "order"))?;
    match ctx.operation.as_str() {
        "cancel_checkout" => check(status == "canceled")?,
        "complete_checkout" => check(matches!(
            status,
            "completed" | "complete_in_progress" | "requires_escalation"
        ))?,
        "create_checkout" | "update_checkout" => check(!matches!(
            status,
            "completed" | "complete_in_progress" | "canceled"
        ))?,
        _ => (),
    }
    if matches!(status, "ready_for_complete" | "completed" | "canceled") {
        check(data["actions"].as_object().is_none_or(|obj| obj.is_empty()))?
    }
    Ok(data)
}

impl Merchant {
    pub(super) fn new(o: UcpCommerce) -> GatewayResult<Self> {
        if (o.cart.is_some() || o.checkout.is_some()) && o.execute_once.is_none()
            || o.checkout.is_some() && o.approve_completion.is_none()
        {
            return Err(config());
        }
        let mut callbacks = HashMap::new();
        let handoff = o
            .cart
            .as_ref()
            .is_some_and(|c| c.get.is_none() && c.cancel.is_none() && c.update.is_none());
        for (key, item) in [("cart", o.cart), ("checkout", o.checkout)] {
            let Some(resource) = item else { continue };
            callbacks.insert(format!("create_{key}"), resource.create.ok_or_else(config)?);
            if key == "cart" && handoff {
                continue;
            }
            callbacks.insert(format!("get_{key}"), resource.get.ok_or_else(config)?);
            callbacks.insert(format!("update_{key}"), resource.update.ok_or_else(config)?);
            callbacks.insert(format!("cancel_{key}"), resource.cancel.ok_or_else(config)?);
            if key == "checkout" {
                callbacks.insert(
                    "complete_checkout".into(),
                    resource.complete.ok_or_else(config)?,
                );
            }
        }
        if let Some(r) = o.order {
            callbacks.insert("get_order".into(), r.get.ok_or_else(config)?);
        }
        if callbacks.is_empty() {
            return Err(config());
        }
        Ok(Self {
            callbacks,
            handoff,
            authorize: o.authorize.ok_or_else(config)?,
            journal: o.execute_once,
            consent: o.approve_completion,
        })
    }
    async fn dispatch(
        &self,
        req: &UcpRequest,
        schema: &Value,
        allowed: &HashSet<String>,
    ) -> UcpResult {
        req.active()?;
        let data = self
            .callbacks
            .get(&req.operation)
            .ok_or_else(UcpError::internal)?(req.clone())
        .await?;
        result(data, schema, req, allowed)
    }
    async fn write(
        self,
        mut ctx: UcpRequest,
        schema: &Value,
        allowed: HashSet<String>,
    ) -> UcpResult {
        if ctx.operation == "complete_checkout" {
            let read = UcpRequest {
                operation: "get_checkout".into(),
                body: json!({}),
                idempotency_key: None,
                ..ctx.clone()
            };
            let current = self.dispatch(&read, schema, &allowed).await?;
            ctx.active()?;
            let until = current["expires_at"]
                .as_str()
                .map(DateTime::parse_from_rfc3339)
                .transpose()
                .map_err(|_| UcpError::internal())?;
            let expired =
                || until.is_some_and(|v| v <= DateTime::<Utc>::from(std::time::SystemTime::now()));
            if current["status"] != "ready_for_complete" || expired() {
                return Err(UcpError::public(
                    409,
                    "checkout_not_ready",
                    "Checkout is not ready for completion.",
                ));
            }
            let (mut proposed, mut terms) = (ctx.clone(), current.clone());
            if !self.consent.as_ref().ok_or_else(UcpError::internal)?(&mut proposed, &mut terms)
                .await?
                || !ctx.unchanged(&proposed)
                || terms != current
                || expired()
            {
                return Err(UcpError::public(
                    403,
                    "approval_required",
                    "Buyer approval required.",
                ));
            }
            ctx.approved_checkout = Some(current)
        }
        self.dispatch(&ctx, schema, &allowed).await
    }

    pub(super) async fn execute(
        &self,
        op: &Operation,
        mut ctx: UcpRequest,
        allowed: HashSet<String>,
    ) -> UcpResult {
        let body = ctx.body.as_object_mut().ok_or_else(UcpError::bad)?;
        if op.name == "complete_checkout" {
            body.remove("cart_id");
        }
        if op.name.starts_with("create_") && body.get("cart_id").is_some_and(Value::is_string) {
            for k in ["line_items", "buyer", "context"] {
                body.remove(k);
            }
        }
        if if op.schema.is_null() {
            !body.is_empty()
        } else {
            schema::validate(&op.schema, &ctx.body, false).is_err()
        } {
            return Err(UcpError::invalid("Invalid UCP commerce request."));
        }
        let mut decision = ctx.clone();
        let who = (self.authorize)(&mut decision).await?;
        if who.as_ref().is_none_or(|s| s.trim().is_empty()) || !ctx.unchanged(&decision) {
            return Err(UcpError::public(
                403,
                "forbidden",
                "UCP operation not authorized.",
            ));
        }
        ctx.principal = who;
        ctx.active()?;
        let schema = &BUNDLE["outputs"][if self.handoff && op.cap == "cart" {
            "handoff"
        } else {
            &op.cap
        }];
        if !op.mutation {
            return self.dispatch(&ctx, schema, &allowed).await;
        }
        let mut key = json!({"principal":ctx.principal,"operation":op.name,"platform":ctx.platform,"idempotencyKey":ctx.idempotency_key,"body":ctx.body});
        if let Some(id) = &ctx.id {
            key["id"] = json!(id)
        }
        key["fingerprint"] = json!(hash_arguments(&key));
        key.as_object_mut().unwrap().remove("body");

        // Only authorized writes cross the cancellation boundary. The journal and
        // merchant must finish together, even if the HTTP/MCP waiter disappears.
        let journal = self.journal.clone().ok_or_else(UcpError::internal)?;
        ctx.cancellation = CancellationToken::new();
        // A single shared future runs the effect even if the journal awaits it twice.
        struct Gate(Arc<AtomicBool>);
        impl Drop for Gate {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release);
            }
        }
        let active = Arc::new(AtomicBool::new(true));
        let gate = Gate(active.clone());
        let pending: Shared<BoxFuture<'static, UcpResult>> = self
            .clone()
            .write(ctx.clone(), schema, allowed.clone())
            .boxed()
            .shared();
        let run: UcpRun = Arc::new(move || {
            let (pending, active) = (pending.clone(), active.clone());
            async move {
                check(active.load(Ordering::Acquire))?;
                pending.await
            }
            .boxed()
        });
        let replay = tokio::spawn(async move {
            let _gate = gate;
            journal(key, run).await
        })
        .await
        .map_err(|_| UcpError::internal())??;
        result(replay, schema, &ctx, &allowed)
    }
}

//! Tool admission, execution and output validation. JSON-RPC framing lives in dispatch.

use super::dispatch::Reply;
use super::*;

impl AgentGateway {
    pub(super) async fn invoke_mcp_tool(
        &self,
        mode: &RequestMode<'_>,
        entry: &Entry,
        params: &Value,
        mut args: Value,
        mut call: Call,
        progress: Option<mpsc::Sender<Value>>,
    ) -> Reply {
        let name = &entry.key;
        let compact = match extract_response_mode(entry, &mut args) {
            Ok(compact) => compact,
            Err(message) => return Reply::invalid(&message),
        };
        // Keep the registration alive through parsing, approval and execution,
        // including early returns and dropped SSE streams.
        let active = self.mcp.track(mode.call_key(&call.id), &call.cancellation);
        let args = match self.parse_mcp_arguments(entry, args, &active.token).await {
            Ok(value) => value,
            Err(reply) => return reply,
        };
        call.tool.clone_from(name);
        let notice = if let Some(service) = &self.opts.approvals {
            let authorize = service.authorize(&call, &entry.info, &args, params, mode.modern);
            let response = tokio::select! {
                biased;
                _ = active.token.cancelled() => return Reply::Silent,
                response = AssertUnwindSafe(authorize).catch_unwind() => response,
            };
            if !self.current_tool(entry) {
                return Reply::invalid(&format!("Unknown tool: {name}"));
            }
            match response {
                Ok(Ok(value)) => value,
                _ => Some(failure(
                    "Approval service unavailable; the call was not executed. Try again later.",
                )),
            }
        } else {
            None
        };

        let mut audit = CancellationAudit::new(
            self,
            json!({"type":"tool_call","tool":name,"agent":mode.caller.name,"ok":false}),
        );
        let from_approval = notice.is_some();
        let run = async {
            if let Some(notice) = notice {
                return Ok(notice);
            }
            // Parsing and external approval do not consume the execution budget.
            let budget = Duration::from_millis(entry.timeout);
            call.deadline = Instant::now().checked_add(budget);
            call.progress = progress.as_ref().map(mpsc::Sender::downgrade);
            match tokio::time::timeout(budget, self.evaluate(entry, args, call, compact)).await {
                Ok(result) => result,
                Err(_) => Ok(failure(&format!(
                    "Tool timed out after {}ms",
                    entry.timeout
                ))),
            }
        };
        let outcome = tokio::select! {
            biased;
            _ = active.token.cancelled() => return Reply::Silent,
            result = AssertUnwindSafe(run).catch_unwind() => result,
        };
        let value = match outcome {
            Ok(Ok(value)) => value,
            Ok(Err(err)) => {
                self.diagnostic("tool", name, &err.message);
                failure(if self.opts.expose_errors {
                    &err.message
                } else {
                    "Tool failed"
                })
            }
            Err(_) => {
                self.diagnostic("tool", name, "handler panicked");
                failure("Tool failed")
            }
        };
        audit.finish();
        self.emit(json!({
            "type": "tool_call",
            "tool": name,
            "agent": mode.caller.name,
            "ok": value["isError"] != true && value.get("error").is_none(),
        }));
        tool_reply(entry, value, from_approval)
    }

    async fn parse_mcp_arguments(
        &self,
        entry: &Entry,
        args: Value,
        cancellation: &CancellationToken,
    ) -> Result<Value, Reply> {
        let parse = async {
            if let Some(parser) = &entry.parse {
                let parsed = parser(args).await?;
                if !parsed.is_object() {
                    return Err(GatewayError::internal("Input parser must return an object"));
                }
                Ok(parsed)
            } else {
                self.validate(&entry.original, &args, false)
                    .map_err(GatewayError::input)?;
                Ok(args)
            }
        };
        let parsed = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(Reply::Silent),
            result = AssertUnwindSafe(parse).catch_unwind() => result,
        };
        // The host can replace an entry while any application callback is awaiting.
        let name = &entry.key;
        if !self.current_tool(entry) {
            return Err(Reply::invalid(&format!("Unknown tool: {name}")));
        }
        match parsed {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(e)) if e.code == Some(-32602) => Err(Reply::invalid(&format!(
                "Invalid arguments for {name}: {}",
                e.message
            ))),
            Ok(Err(e)) => {
                self.diagnostic("input parser", name, &e.message);
                Err(Reply::error(
                    -32603,
                    if self.opts.expose_errors {
                        &e.message
                    } else {
                        "Internal error"
                    },
                ))
            }
            Err(_) => {
                self.diagnostic("input parser", name, "handler panicked");
                Err(Reply::error(-32603, "Internal error"))
            }
        }
    }

    fn validate(&self, schema: &Value, data: &Value, output: bool) -> Result<(), String> {
        match &self.opts.validator {
            Some(f) => f(schema, data, output),
            None => schema::validate(schema, data, output),
        }
    }

    fn current_tool(&self, entry: &Entry) -> bool {
        self.entries["tools"]
            .get(&entry.key)
            .is_some_and(|live| std::ptr::eq(live.as_ref(), entry))
    }

    async fn evaluate(
        &self,
        entry: &Entry,
        args: Value,
        call: Call,
        compact: bool,
    ) -> GatewayResult {
        let retired = || error(&call.id, -32602, &format!("Unknown tool: {}", entry.key));
        if !self.current_tool(entry) {
            return Ok(retired());
        }
        let hook_failure = |err: GatewayError| {
            self.diagnostic("tool hook", &entry.key, &err.message);
            failure(if self.opts.expose_errors {
                &err.message
            } else {
                "Hook failed"
            })
        };
        let mut value = match &self.opts.before {
            Some(run) => match run(args.clone(), call.clone()).await {
                Ok(value) => value,
                Err(err) => return Ok(hook_failure(err)),
            },
            None => Value::Null,
        };
        if !self.current_tool(entry) {
            return Ok(retired());
        }
        if value.is_null() {
            value = run_handler(entry.run.clone(), args.clone(), call.clone()).await?;
        }
        if let Some(run) = &self.opts.after {
            let next = match run(json!({"arguments":args,"result":value}), call).await {
                Ok(value) => value,
                Err(err) => return Ok(hook_failure(err)),
            };
            if !next.is_null() {
                value = next
            }
        }
        self.validate_tool_result(entry, value, compact)
    }

    fn validate_tool_result(
        &self,
        entry: &Entry,
        mut value: Value,
        compact: bool,
    ) -> GatewayResult {
        if !value.is_object() {
            return Err(GatewayError::internal("Invalid tool result"));
        }
        if !["content", "isError", "error", "structuredContent"]
            .iter()
            .any(|k| value.get(*k).is_some())
        {
            value = json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value})
        }
        let Some(schema) = entry.info.get("outputSchema") else {
            return Ok(value);
        };
        if value["isError"] == true || value.get("error").is_some() {
            return Ok(value);
        }
        let full = if entry.project.is_some() {
            &schema["anyOf"][0]
        } else {
            schema
        };
        let invalid = |reason: &str| {
            if self.opts.validator.is_none() && reason.ends_with("exceeds the work limit") {
                eprintln!(
                    "[agentgate] tool {}: output validation exceeded its work limit",
                    entry.key
                );
                failure("Tool result withheld because output validation exceeded its work limit.")
            } else {
                failure("Tool result did not match its output schema.")
            }
        };
        if !value["structuredContent"].is_object() {
            return Ok(invalid(""));
        }
        if let Err(problem) = self.validate(full, &value["structuredContent"], true) {
            return Ok(invalid(&problem));
        }
        if compact {
            if let Some(plan) = &entry.project {
                plan.apply(&mut value["structuredContent"])
            }
            if let Err(problem) =
                self.validate(&schema["anyOf"][1], &value["structuredContent"], true)
            {
                return Ok(invalid(&problem));
            }
            value["content"] =
                json!([{"type":"text","text":value["structuredContent"].to_string()}]);
        }
        Ok(value)
    }
}

fn extract_response_mode(entry: &Entry, args: &mut Value) -> Result<bool, String> {
    let Some(object) = args.as_object_mut() else {
        let category = match args {
            Value::Array(_) => "array",
            Value::Bool(_) => "boolean",
            Value::String(_) => "string",
            Value::Number(n) if n.as_f64().is_some_and(|x| x.fract() == 0.0) => "integer",
            _ => "number",
        };
        return Err(format!(
            "Invalid arguments for {}: $: expected object, got {category}",
            entry.key
        ));
    };
    if entry.project.is_none() {
        return Ok(false);
    }
    let Some(mode) = object.remove("responseMode") else {
        return Ok(false);
    };
    match mode.as_str() {
        Some("full") => Ok(false),
        Some("compact") => Ok(true),
        _ => Err("responseMode must be \"full\" or \"compact\".".into()),
    }
}

fn tool_reply(entry: &Entry, mut value: Value, from_approval: bool) -> Reply {
    if let Some(err) = value.get("error") {
        return Reply::Error(err.clone());
    }
    let pending = from_approval && value["structuredContent"]["approval"]["status"] == "pending";
    // Output schemas describe successful results. Preserve structured error
    // details in metadata without pretending they match the success schema.
    if entry.info.get("outputSchema").is_some()
        && value["isError"] == true
        && let Some(details) = value
            .as_object_mut()
            .and_then(|v| v.remove("structuredContent"))
    {
        if !value["_meta"].is_object() {
            value["_meta"] = json!({});
        }
        value["_meta"]["io.github.bdbrown4.agentgate/errorData"] = details;
    }
    if pending {
        Reply::PendingApproval(value)
    } else {
        Reply::Complete(value)
    }
}

async fn run_handler(run: Handler, input: Value, context: Call) -> GatewayResult {
    let cancellation = context.cancellation.clone();
    // The waiter can be dropped at any time. Keep the tool alive only long
    // enough for cancellation-aware cleanup, then drop its future.
    tokio::spawn(async move {
        if cancellation.is_cancelled() {
            return Err(GatewayError::internal("Tool cancelled"));
        }
        let work = run(input, context);
        tokio::pin!(work);
        tokio::select! {
            biased;
            _ = cancellation.cancelled() => {
                let _ = tokio::time::timeout(Duration::from_millis(250), work).await;
                Err(GatewayError::internal("Tool cancelled"))
            }
            result = &mut work => result,
        }
    })
    .await
    .map_err(|_| GatewayError::internal("Tool handler panicked"))?
}

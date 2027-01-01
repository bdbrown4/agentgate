//! Dispatch JSON-RPC methods after transport and session checks.

use super::*;

/// Only the approval service can produce a pending observation. A tool can
/// return the same JSON shape without changing how the call is counted.
pub(super) enum Reply {
    Complete(Value),
    PendingApproval(Value),
    Error(Value),
    Silent,
}

impl Reply {
    pub(super) fn error(code: i32, message: &str) -> Self {
        Self::Error(json!({"code": code, "message": message}))
    }

    pub(super) fn invalid(message: &str) -> Self {
        Self::error(-32602, message)
    }
}

impl AgentGateway {
    pub(super) async fn mcp_dispatch(
        self: &Arc<Self>,
        mode: &RequestMode<'_>,
        body: &Value,
        headers: &mut HeaderMap,
        progress: Option<mpsc::Sender<Value>>,
    ) -> Option<Value> {
        let observation = self
            .mcp_analytics
            .as_ref()
            .and_then(|counter| counter.begin(mode.request, body, mode.modern));
        let request_id = id(body);
        let reply = self
            .mcp_message(mode, body, &request_id, headers, progress)
            .await;
        let pending = matches!(reply, Reply::PendingApproval(_));
        let envelope = match reply {
            Reply::Silent => return None,
            Reply::Error(err) => json!({"jsonrpc": "2.0", "id": request_id, "error": err}),
            Reply::Complete(mut value) | Reply::PendingApproval(mut value) => {
                if !value.is_object() {
                    error(&request_id, -32603, "Internal error")
                } else {
                    if mode.modern {
                        self.decorate_mcp_result(str_field(body, "method"), &mut value, headers);
                    }
                    result(&request_id, value)
                }
            }
        };
        if let Some(mut observation) = observation {
            observation.finish(&envelope, pending);
        }
        Some(envelope)
    }

    async fn mcp_message(
        self: &Arc<Self>,
        mode: &RequestMode<'_>,
        body: &Value,
        request_id: &Value,
        headers: &mut HeaderMap,
        progress: Option<mpsc::Sender<Value>>,
    ) -> Reply {
        let params = &body["params"];
        let method = str_field(body, "method");
        if method == "notifications/cancelled" {
            let target = &params["requestId"];
            if target.is_number() || target.is_string() {
                self.mcp.cancel(&mode.call_key(target));
            }
            return Reply::Silent;
        }
        let has_method = body["method"].is_string();
        let notification = has_method && body.get("id").is_none();
        let response = !has_method
            && body["jsonrpc"] == "2.0"
            && (body.get("result").is_some() || body.get("error").is_some());
        if notification || response {
            return Reply::Silent;
        }
        if !has_method || body["jsonrpc"] != "2.0" {
            return Reply::error(-32600, "Invalid Request");
        }

        match method {
            "initialize" if !mode.modern => self.initialize_mcp(mode.caller, params, headers),
            "ping" if !mode.modern => Reply::Complete(json!({})),
            "server/discover" if mode.modern => Reply::Complete(json!({
                "supportedVersions": self.versions,
                "capabilities": self.capabilities(),
                "instructions": self.instructions(),
            })),
            "tools/list" | "resources/list" | "prompts/list" => {
                let kind = method.trim_end_matches("/list");
                Reply::Complete(json!({(kind): self.visible(kind, mode.caller)}))
            }
            "tools/call" => {
                self.invoke_mcp_entry(mode, "tools", params, request_id, progress)
                    .await
            }
            "prompts/get" => {
                self.invoke_mcp_entry(mode, "prompts", params, request_id, None)
                    .await
            }
            "resources/read" => {
                self.invoke_mcp_entry(mode, "resources", params, request_id, None)
                    .await
            }
            _ => Reply::error(-32601, &format!("Method not found: {method}")),
        }
    }

    fn initialize_mcp(&self, caller: &Principal, params: &Value, headers: &mut HeaderMap) -> Reply {
        let selected = self
            .versions
            .iter()
            .find(|version| *version == str_field(params, "protocolVersion"))
            .unwrap_or(&self.versions[0]);
        let Some(session_id) =
            self.mcp
                .start(caller, selected.clone(), self.opts.mcp_session_limits)
        else {
            return Reply::error(-32000, "Maximum active sessions reached");
        };
        set(headers, "mcp-session-id", &session_id);
        Reply::Complete(json!({
            "protocolVersion": selected,
            "serverInfo": self.info,
            "capabilities": self.capabilities(),
            "instructions": self.instructions(),
        }))
    }

    async fn invoke_mcp_entry(
        self: &Arc<Self>,
        mode: &RequestMode<'_>,
        kind: &str,
        params: &Value,
        request_id: &Value,
        progress: Option<mpsc::Sender<Value>>,
    ) -> Reply {
        let field = if kind == "resources" { "uri" } else { "name" };
        let name = str_field(params, field);
        let caller = mode.caller;
        // A hidden entry and a missing one must be indistinguishable even if
        // arguments are malformed. Diagnostics stay on the server.
        let unknown = || Reply::invalid(&format!("Unknown {}: {name}", kind.trim_end_matches('s')));
        let Some(entry) = self.entries[kind].get(name) else {
            return unknown();
        };
        if !caller.has(&entry.scopes) {
            if kind == "tools" {
                self.emit(json!({"type":"tool_call","tool":name,"agent":caller.name,"ok":false}));
            }
            return unknown();
        }

        let args = params
            .get("arguments")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let mut call = Call::new(
            self.clone(),
            mode.request.clone(),
            caller.clone(),
            request_id.clone(),
        );
        call.meta = params["_meta"].clone();
        call.capabilities = call.meta[CAPS].clone();
        if kind == "tools" {
            return self
                .invoke_mcp_tool(mode, &entry, params, args, call, progress)
                .await;
        }
        if kind == "prompts"
            && let Err(message) = validate_prompt(&entry, &args)
        {
            return Reply::invalid(&message);
        }
        match AssertUnwindSafe(async { (entry.run)(args, call).await })
            .catch_unwind()
            .await
        {
            Ok(Ok(value)) => Reply::Complete(value),
            Ok(Err(e)) => {
                self.diagnostic(kind, name, &e.message);
                Reply::error(
                    -32603,
                    if self.opts.expose_errors {
                        &e.message
                    } else {
                        "Internal error"
                    },
                )
            }
            Err(_) => {
                self.diagnostic(kind, name, "handler panicked");
                Reply::error(-32603, "Internal error")
            }
        }
    }

    fn decorate_mcp_result(&self, method: &str, output: &mut Value, headers: &mut HeaderMap) {
        if output.get("resultType").is_none() {
            output["resultType"] = "complete".into();
        }
        if !output["_meta"].is_object() {
            output["_meta"] = json!({});
        }
        output["_meta"][INFO] = self.info.clone();
        match method {
            "server/discover" => {
                output["ttlMs"] = 3600000.into();
                output["cacheScope"] = "public".into();
            }
            "tools/list" | "resources/list" | "prompts/list" | "resources/read" => {
                output["ttlMs"] = 60000.into();
                output["cacheScope"] = "private".into();
                set(headers, "cache-control", "private, no-store");
                discovery::vary(headers, "Authorization, X-API-Key");
            }
            _ => (),
        }
    }
}

fn validate_prompt(entry: &Entry, args: &Value) -> Result<(), String> {
    if !args.is_object() {
        return Err("Prompt arguments must be an object".into());
    }
    if let Some(definitions) = entry.info["arguments"].as_array() {
        for argument in definitions {
            let name = str_field(argument, "name");
            if argument["required"] == true && !args[name].is_string() {
                return Err(format!(
                    "Missing required argument for {}: {name}",
                    entry.key
                ));
            }
        }
    }
    Ok(())
}

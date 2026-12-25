use super::*;
use agentgate_connect::gateway::{AgentGateway, ApiKey, GatewayError, Options, handler};
use std::sync::Mutex;
type Log = Arc<Mutex<Vec<Value>>>;
fn record(log: &Log, stage: &str, data: &Value) {
    log.lock().unwrap().push(json!([stage, data]));
}
pub async fn run(_: &SharedStore, c: &Value) -> StoreResult<Value> {
    let trace = Log::default();
    let before = trace.clone();
    let after = trace.clone();
    let validator = trace.clone();
    let reject = c["custom"] == "reject";
    let action = text(c, "action").to_owned();
    let pre = action.clone();
    let post = action.clone();
    let early = c["reply"].clone();
    let replacement = c["replacement"].clone();
    let mut options = Options {
        keys: vec![ApiKey {
            key: "trusted".into(),
            name: None,
            scopes: vec!["read".into()],
        }],
        before: Some(handler(move |args, call| {
            record(&before, "before", &args);
            let next = match pre.as_str() {
                "block" => Err(GatewayError::internal("private diagnostic")),
                "remove" => {
                    call.gateway.unregister("tools", "fold");
                    Ok(Value::Null)
                }
                "early" => Ok(early.clone()),
                _ => Ok(Value::Null),
            };
            async move { next }
        })),
        after: Some(handler(move |pair, _| {
            record(&after, "after", &pair["arguments"]);
            let next = match post.as_str() {
                "error" => Err(GatewayError::internal("private diagnostic")),
                "replace" => Ok(replacement.clone()),
                _ => Ok(Value::Null),
            };
            async move { next }
        })),
        ..Options::site("Tools", super::approval::SITE)
    };
    if c["custom"].is_string() {
        options.validator = Some(Arc::new(move |schema, value, output| {
            record(&validator, "validate", schema);
            if reject {
                return Err("declined".into());
            }
            agentgate_connect::gateway::schema::validate(schema, value, output)
        }));
    }
    let gateway = Arc::new(AgentGateway::new(options)?);
    let g = Arc::downgrade(&gateway);
    let mut info = json!({"name":"fold","description":"Price it.","inputSchema":c["input"],"outputSchema":c["schema"]});
    if c["hidden"] == true {
        info["scopes"] = json!(["read"])
    } else {
        info["public"] = true.into()
    }
    let run = trace.clone();
    let parse = trace.clone();
    let reply = c["reply"].clone();
    let fail = action == "fail";
    let register = gateway.use_named("lifecycle", "", move |api| {
        let fold = move |args: Value, call: agentgate_connect::gateway::Call| {
            record(&run, "run", &json!({"args":args,"mark":call.meta["mark"]}));
            let value = reply.clone();
            async move {
                if fail {
                    Err(GatewayError::internal("private diagnostic"))
                } else {
                    Ok(value)
                }
            }
        };
        if c["parser"] == true {
            api.tool_with_parser(
                info,
                move |args| {
                    record(&parse, "parse", &args);
                    let next = match action.as_str() {
                        "reject" => Err(GatewayError::input("qty: invalid")),
                        "fault" => Err(GatewayError::internal("private diagnostic")),
                        _ => {
                            if action == "retire" {
                                g.upgrade().unwrap().unregister("tools", "fold");
                            }
                            Ok(json!({"count":text(&args,"qty").parse::<i64>().unwrap()}))
                        }
                    };
                    async move { next }
                },
                fold,
            )
        } else {
            api.tool(info, fold)
        }
    });
    if register.is_err() {
        return Ok(json!({"declared":false}));
    }
    let response = super::approval::exchange_shared(gateway, &c["request"]).await?;
    let stages = trace.lock().unwrap().clone();
    Ok(json!({"declared":true,"response":response,"trace":stages}))
}

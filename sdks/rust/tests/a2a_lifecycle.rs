//! A2A lifecycle tests use only an in-process gateway and synthetic storage.
use agentgate_connect::{gateway::*, state::MemoryStore};
use axum::{
    body::{Body, to_bytes},
    http::Request,
    response::Response,
};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering::SeqCst},
    },
    time::Duration,
};
use tokio::{sync::Notify, time::timeout};

const ROOT: &str = "https://shop.example";
fn api(opts: AgentOptions) -> Options {
    Options {
        a2a: opts,
        keys: vec![
            ApiKey {
                key: "a".into(),
                name: None,
                scopes: vec![],
            },
            ApiKey {
                key: "b".into(),
                name: None,
                scopes: vec![],
            },
        ],
        ..Options::site("Shop", ROOT)
    }
}
fn gateway(opts: AgentOptions) -> Arc<AgentGateway> {
    Arc::new(AgentGateway::new(api(opts)).unwrap())
}
fn request(method: &str, p: Value, key: &str, version: &str) -> Request<Body> {
    let mut req = Request::post(format!("{ROOT}/a2a")).header("content-type", "application/json");
    if !key.is_empty() {
        req = req.header("x-api-key", key);
    }
    if !version.is_empty() {
        req = req.header("a2a-version", version);
    }
    req.body(Body::from(
        json!({"jsonrpc":"2.0","id":42,"method":method,"params":p}).to_string(),
    ))
    .unwrap()
}
async fn text(response: Response) -> String {
    let bytes = timeout(
        Duration::from_secs(3),
        to_bytes(response.into_body(), 4 << 20),
    )
    .await
    .unwrap()
    .unwrap();
    String::from_utf8(bytes.to_vec()).unwrap()
}
async fn data(response: Response) -> Value {
    let s = text(response).await;
    serde_json::from_str(&s).unwrap_or_else(|_| panic!("Unexpected reply {s}"))
}
async fn rpc(g: &Arc<AgentGateway>, method: &str, p: Value) -> Value {
    data(g.handle(request(method, p, "a", "")).await).await
}
fn msg(id: &str) -> Value {
    let mut p = json!({"message":{"parts":[{"kind":"text","text":"hi"}],"role":"user"}});
    if !id.is_empty() {
        p["message"]["taskId"] = id.into();
    }
    p
}
fn initial(id: &str) -> Value {
    json!({"kind":"task","id":id,"status":{"state":"working"},"history":[{"id":"a"},{"id":"b"}]})
}
fn done(id: &str) -> Value {
    json!({"kind":"status-update","taskId":id,"status":{"state":"completed"}})
}
async fn wait_state(s: &dyn AgentTaskStore, id: &str, status: &str) {
    timeout(Duration::from_secs(3), async {
        loop {
            if s.get(id)
                .await
                .unwrap()
                .is_some_and(|v| v["status"]["state"] == status)
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn cancel_owns_all_waiters_including_initial_stream_and_preserves_terminal_state() {
    let store = Arc::new(MemoryTaskStore::default());
    let stopped = Arc::new(AtomicUsize::new(0));
    let continuation = Arc::new(Notify::new());
    let (started, stops, rest) = (continuation.clone(), stopped.clone(), stopped.clone());
    let events = Arc::new(Mutex::new(vec![]));
    let sink = events.clone();
    let g = Arc::new(
        AgentGateway::new(Options {
            on_event: Some(Arc::new(move |v| sink.lock().unwrap().push(v))),
            ..api(AgentOptions {
                store: Some(store.clone()),
                stream: Some(Arc::new(move |_, call| {
                    let stops = stops.clone();
                    stream::iter([Ok(initial("cart"))])
                        .chain(stream::once(async move {
                            call.cancellation.cancelled().await;
                            stops.fetch_add(1, SeqCst);
                            Ok(done("cart"))
                        }))
                        .boxed()
                })),
                on_message: Some(handler(move |_, call| {
                    let (rest, started) = (rest.clone(), started.clone());
                    async move {
                        started.notify_one();
                        call.cancellation.cancelled().await;
                        rest.fetch_add(1, SeqCst);
                        Ok(done("cart"))
                    }
                })),
                ..Default::default()
            })
        })
        .unwrap(),
    );
    let first = g.handle(request("message/stream", msg(""), "a", "")).await;
    wait_state(store.as_ref(), "cart", "working").await;
    let other = g.clone();
    let second = tokio::spawn(async move { rpc(&other, "message/send", msg("cart")).await });
    timeout(Duration::from_secs(2), continuation.notified())
        .await
        .unwrap();
    for user in ["", "b"] {
        for (method, params) in [
            ("tasks/get", json!({"id":"cart"})),
            ("tasks/cancel", json!({"id":"cart"})),
            ("message/send", msg("cart")),
        ] {
            let denial = data(g.handle(request(method, params, user, "")).await).await;
            assert_eq!(denial["error"]["code"], -32001, "{denial}");
            assert!(
                !denial["error"]["message"]
                    .as_str()
                    .unwrap()
                    .contains("cart")
            );
        }
    }
    assert_eq!(
        rpc(&g, "tasks/cancel", json!({"id":"cart"})).await["result"]["status"]["state"],
        "canceled"
    );
    assert_eq!(
        second.await.unwrap()["result"]["status"]["state"],
        "canceled"
    );
    let lines = text(first).await;
    let replies: Vec<Value> = lines
        .lines()
        .filter_map(|s| s.strip_prefix("data: "))
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(
        replies.last().unwrap()["result"]["status"]["state"],
        "canceled"
    );
    assert_eq!(stopped.load(SeqCst), 2);
    assert_eq!(
        rpc(&g, "tasks/get", json!({"id":"cart"})).await["result"]["status"]["state"],
        "canceled"
    );
    assert_eq!(
        rpc(&g, "message/send", msg("cart")).await["error"]["code"],
        -32004
    );
    assert_eq!(
        rpc(&g, "message/send", msg("missing")).await["error"]["code"],
        -32001
    );
    assert_eq!(
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|v| v["type"] == "a2a_message")
            .count(),
        2
    );
}

#[tokio::test]
async fn disconnected_stream_and_send_continue_persisting() {
    let store = Arc::new(MemoryTaskStore::default());
    let sent = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let stream_gate = Arc::new(Notify::new());
    let (started, gate, streaming) = (sent.clone(), release.clone(), stream_gate.clone());
    let g = gateway(AgentOptions {
        store: Some(store.clone()),
        stream: Some(Arc::new(move |_, _| {
            let streaming = streaming.clone();
            stream::iter([Ok(initial("daily"))])
                .chain(stream::once(async move {
                    streaming.notified().await;
                    Ok(done("daily"))
                }))
                .boxed()
        })),
        on_message: Some(handler(move |_, _| {
            let (started, gate) = (started.clone(), gate.clone());
            async move {
                started.notify_one();
                gate.notified().await;
                Ok(initial("once"))
            }
        })),
        ..Default::default()
    });
    let response = g.handle(request("message/stream", msg(""), "a", "")).await;
    wait_state(store.as_ref(), "daily", "working").await;
    drop(response);
    stream_gate.notify_one();
    wait_state(store.as_ref(), "daily", "completed").await;
    let request = tokio::spawn(async move { rpc(&g, "message/send", msg("")).await });
    timeout(Duration::from_secs(2), sent.notified())
        .await
        .unwrap();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    release.notify_one();
    wait_state(store.as_ref(), "once", "working").await;
}

#[tokio::test]
async fn stream_and_message_panics_keep_the_rpc_id_and_mask_the_error() {
    let g = gateway(AgentOptions {
        stream: Some(Arc::new(|_, _| panic!("private cause"))),
        on_message: Some(handler(|_, _| async { panic!("private cause") })),
        ..Default::default()
    });
    for method in ["message/stream", "message/send"] {
        let result = text(g.handle(request(method, msg(""), "a", "")).await).await;
        assert!(
            result.contains("\"id\":42")
                && result.contains("-32603")
                && result.contains("Internal error"),
            "{result}"
        );
        assert!(!result.contains("private cause"));
    }
}

#[tokio::test]
async fn current_and_legacy_message_parts_history_security_and_version() {
    let sent = Arc::new(Mutex::new(Value::Null));
    let actual = sent.clone();
    let g = gateway(AgentOptions {
        on_message: Some(handler(move |message, _| {
            *actual.lock().unwrap() = message.clone();
            async move {
                let mut task = initial("files");
                task["history"] = json!([message, message]);
                Ok(task)
            }
        })),
        ..Default::default()
    });
    let card = g.agent_card(true);
    assert_eq!(
        card["securitySchemes"]["apiKey"]["apiKeySecurityScheme"],
        json!({"name":"X-API-Key","location":"header"})
    );
    assert_eq!(
        card["securityRequirements"][1]["schemes"]["bearer"],
        json!({"list":[]})
    );
    assert_eq!(
        g.agent_card(false)["securitySchemes"]["apiKey"]["type"],
        "apiKey"
    );
    let message = json!({"messageId":"m","role":"ROLE_USER","parts":[
        {"raw":"AA==","filename":"a.png","mediaType":"image/png","metadata":{"test":1}},
        {"url":"https://shop.example/files/test","filename":"note.txt","mediaType":"text/plain","metadata":{"test":2}},
        {"text":"hello","metadata":{"test":3}},{"data":{"label":"x"},"metadata":{"test":4}}]});
    let params = json!({"message":message,"configuration":{"historyLength":1}});
    for version in ["2.0", "99", "incorrect"] {
        let reply = data(
            g.handle(request("SendMessage", params.clone(), "a", version))
                .await,
        )
        .await;
        assert_eq!(reply["error"]["code"], -32009);
    }
    assert!(sent.lock().unwrap().is_null());
    let result = data(g.handle(request("SendMessage", params, "a", "1.1")).await).await;
    assert_eq!(result["result"]["task"]["history"], json!([message]));
    let normalized = sent.lock().unwrap().clone();
    assert_eq!(
        normalized["parts"][0],
        json!({"kind":"file","file":{"bytes":"AA==","name":"a.png","mimeType":"image/png"},"metadata":{"test":1}})
    );
    assert_eq!(normalized["parts"][1]["file"]["name"], "note.txt");
    let old = data(
        g.handle(request(
            "message/send",
            json!({"message":normalized,"configuration":{"historyLength":0}}),
            "a",
            "0.3",
        ))
        .await,
    )
    .await;
    assert!(old["result"].get("history").is_none());
    let full = rpc(&g, "tasks/get", json!({"id":"files"})).await;
    assert_eq!(full["result"]["history"].as_array().unwrap().len(), 2);
}

fn backing(store: Arc<dyn AgentTaskStore>) -> Arc<AgentGateway> {
    gateway(AgentOptions {
        store: Some(store),
        on_message: Some(handler(|message, _| async move {
            Ok(message["result"].clone())
        })),
        ..Default::default()
    })
}
async fn write(g: &Arc<AgentGateway>, id: &str, value: Value) -> Value {
    let mut input = msg(id);
    input["message"]["result"] = value;
    let reply = rpc(g, "message/send", input).await;
    assert!(reply.get("result").is_some(), "{reply}");
    reply["result"].clone()
}
fn chunk(id: &str, article: &str, append: bool, part: &str) -> Value {
    json!({"kind":"artifact-update","taskId":id,"append":append,"artifact":{"artifactId":article,"parts":[{"kind":"text","text":part}]}})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn independent_gateways_merge_or_replace_artifacts_atomically() {
    let store = Arc::new(MemoryStore::new());
    let gateways: Vec<_> = (0..4)
        .map(|_| {
            backing(Arc::new(StateTaskStore {
                store: store.clone(),
                ttl: None,
            }))
        })
        .collect();
    write(&gateways[0], "", initial("a")).await;
    let mut jobs = tokio::task::JoinSet::new();
    for i in 0..80 {
        let g = gateways[i % 4].clone();
        jobs.spawn(async move {
            write(&g, "a", chunk("a", &format!("part-{i}"), false, "piece")).await
        });
    }
    while let Some(result) = jobs.join_next().await {
        result.unwrap();
    }
    for (i, label) in ["old", "Hel", "lo", " world"].into_iter().enumerate() {
        write(&gateways[i], "a", chunk("a", "message", i > 1, label)).await;
    }
    let reply = rpc(&gateways[1], "tasks/get", json!({"id":"a"})).await;
    let artifacts = reply["result"]["artifacts"].as_array().unwrap();
    assert_eq!(artifacts.len(), 81);
    assert_eq!(
        artifacts.last().unwrap()["parts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["text"].as_str().unwrap())
            .collect::<String>(),
        "Hello world"
    );
    rpc(&gateways[1], "tasks/cancel", json!({"id":"a"})).await;
    // Even a late event produced by a worker unaware of the cancel must be ignored.
    let stopped = write(&gateways[3], "", done("a")).await;
    assert_eq!(stopped["status"]["state"], "canceled");
    let stored = rpc(&gateways[2], "tasks/get", json!({"id":"a"})).await;
    assert_eq!(stored["result"]["status"]["state"], "canceled");
}

#[tokio::test]
async fn thousands_of_chunks_keep_the_single_artifact_and_all_parts() {
    let store = Arc::new(MemoryTaskStore::default());
    let g = gateway(AgentOptions {
        store: Some(store.clone()),
        stream: Some(Arc::new(|_, _| {
            stream::iter(
                std::iter::once(Ok(initial("many")))
                    .chain((0..2_000).map(|_| Ok(chunk("many", "one", true, "s"))))
                    .chain([Ok(done("many"))]),
            )
            .boxed()
        })),
        ..Default::default()
    });
    let response = g.handle(request("message/stream", msg(""), "a", "")).await;
    wait_state(store.as_ref(), "many", "working").await;
    drop(response);
    wait_state(store.as_ref(), "many", "completed").await;
    let task = store.get("many").await.unwrap().unwrap();
    assert_eq!(task["artifacts"].as_array().unwrap().len(), 1);
    assert_eq!(
        task["artifacts"][0]["parts"].as_array().unwrap().len(),
        2_000
    );
}

struct SlowStore {
    inner: MemoryTaskStore,
    started: Notify,
    release: Notify,
}
#[async_trait::async_trait]
impl AgentTaskStore for SlowStore {
    async fn get(&self, id: &str) -> GatewayResult<Option<Value>> {
        self.inner.get(id).await
    }
    async fn set(&self, task: Value) -> GatewayResult<()> {
        if task["id"] == "slow" {
            self.started.notify_one();
            self.release.notified().await;
        }
        self.inner.set(task).await
    }
}
#[tokio::test]
async fn slow_custom_store_does_not_hold_up_other_tasks() {
    let s = Arc::new(SlowStore {
        inner: MemoryTaskStore::default(),
        started: Notify::new(),
        release: Notify::new(),
    });
    let g = backing(s.clone());
    write(&g, "", initial("normal")).await;
    let slow = g.clone();
    let pending = tokio::spawn(async move { write(&slow, "", initial("slow")).await });
    timeout(Duration::from_secs(2), s.started.notified())
        .await
        .unwrap();
    let c = timeout(
        Duration::from_secs(1),
        rpc(&g, "tasks/cancel", json!({"id":"normal"})),
    )
    .await
    .unwrap();
    assert_eq!(c["result"]["status"]["state"], "canceled");
    s.release.notify_one();
    pending.await.unwrap();
}

#[tokio::test]
async fn delegated_tasks_survive_replica_changes_without_crossing_tenants() {
    use agentgate_connect::state::StateStore;
    use federation::*;
    let persistence = Arc::new(MemoryStore::new());
    let posted = Arc::new(AtomicUsize::new(0));
    let count = posted.clone();
    let transport: ServiceTransport = Arc::new(move |r| {
        let count = count.clone();
        Box::pin(async move {
            let payload = if r.method() == "GET" {
                json!({"skills":[{"id":"plan","name":"Plan","description":"Plan local pickup"}]})
            } else {
                count.fetch_add(1, SeqCst);
                let v: Value =
                    serde_json::from_slice(r.body().unwrap().as_bytes().unwrap()).unwrap();
                json!({"jsonrpc":"2.0","id":v["id"],"result":{"kind":"task","id":"source","status":{"state":"working","message":null},"artifacts":null,"history":null}})
            };
            Ok(axum::http::Response::builder()
                .header("content-type", "application/json")
                .body(payload.to_string())
                .unwrap()
                .into())
        })
    });
    let federation = FederationOptions {
        store: Some(persistence.clone()),
        a2a: vec![FederationSource {
            config: json!({"url":"https://agent.example","namespace":"shop","skills":["plan"],"scopes":["talk"]}),
            transport: Some(transport),
            ..Default::default()
        }],
        ..Default::default()
    };
    let opts = Options {
        verify: Some(Arc::new(|token, _| {
            Box::pin(async move {
                Ok(Some(Principal {
                    id: "owner".into(),
                    name: "shopper".into(),
                    anonymous: false,
                    tenant: Some(token),
                    scopes: vec!["talk".into()],
                }))
            })
        })),
        ..Options::site("Shop", ROOT)
    };
    let a = Arc::new(
        create_federated_gateway(opts.clone(), federation.clone())
            .await
            .unwrap(),
    );
    let mut input = msg("");
    input["message"]["metadata"] = json!({"agentgate.skill":"shop__plan"});
    let first = rpc(&a, "message/send", input).await;
    let id = first["result"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("{first}"));
    assert!(id.starts_with("agf-task-"));
    assert!(first["result"]["history"].is_null());
    assert!(first["result"]["artifacts"].is_null());
    assert!(first["result"]["status"]["message"].is_null());
    let key = format!("federation:a2a:{ROOT}/a2a:{id}");
    let mut stored = persistence.get(&key).await.unwrap().unwrap();
    assert_eq!(stored["endpoint"], "https://agent.example/");
    // The next worker may encounter an older record stored without the trailing slash.
    stored["endpoint"] = "https://agent.example".into();
    persistence.set(&key, stored, None).await.unwrap();
    drop(a);
    let b = Arc::new(
        create_federated_gateway(opts.clone(), federation.clone())
            .await
            .unwrap(),
    );
    let got = rpc(&b, "tasks/get", json!({"id":id})).await;
    assert_eq!(got["result"]["metadata"]["owner"], "owner", "{got}");
    assert_eq!(got["result"]["metadata"]["tenant"], "a");
    for (verb, params) in [
        ("tasks/get", json!({"id":id})),
        ("message/send", msg(id)),
        ("tasks/cancel", json!({"id":id})),
    ] {
        let refused = data(b.handle(request(verb, params, "b", "")).await).await;
        assert_eq!(refused["error"]["code"], -32001, "{refused}");
    }
    assert_eq!(posted.load(SeqCst), 2);
    assert_eq!(rpc(&b, "message/send", msg(id)).await["result"]["id"], id);
    assert_eq!(posted.load(SeqCst), 4); // lookup, then send

    // A completed local snapshot still belongs to the delegated peer.
    // Reconfiguration cannot silently turn its id into a local capability.
    let mut opts = opts;
    opts.a2a.store = Some(Arc::new(StateTaskStore {
        store: persistence.clone(),
        ttl: None,
    }));
    let mut snapshot = got["result"].clone();
    snapshot["status"]["state"] = "completed".into();
    persistence
        .set(&format!("a2a:task:{id}"), snapshot.clone(), None)
        .await
        .unwrap();
    let retained = Arc::new(
        create_federated_gateway(opts.clone(), federation.clone())
            .await
            .unwrap(),
    );
    assert_eq!(
        rpc(&retained, "tasks/get", json!({"id": id})).await["result"],
        snapshot
    );
    let allowed_calls = posted.load(SeqCst);
    let mut other = federation.clone();
    other.a2a[0].config["url"] = "https://agent.example/changed".into();
    let mut limited = federation;
    limited.a2a[0].config["scopes"] = json!(["another"]);
    for source in [FederationOptions::default(), other, limited] {
        let disabled = Arc::new(
            create_federated_gateway(opts.clone(), source)
                .await
                .unwrap(),
        );
        for (verb, params) in [
            ("tasks/get", json!({"id":id})),
            ("message/send", msg(id)),
            ("tasks/cancel", json!({"id":id})),
        ] {
            let denied = rpc(&disabled, verb, params).await;
            assert_eq!(denied["error"]["code"], -32001, "{denied}");
        }
    }
    assert_eq!(posted.load(SeqCst), allowed_calls);
}

#[tokio::test]
async fn disconnect_stops_an_unbound_stream_without_a_task() {
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    let g = gateway(AgentOptions {
        stream: Some(Arc::new(move |_, call| {
            sender.send(call.cancellation).unwrap();
            stream::pending().boxed()
        })),
        ..Default::default()
    });
    let response = g.handle(request("message/stream", msg(""), "a", "")).await;
    let token = timeout(Duration::from_secs(2), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(!token.is_cancelled());
    drop(response);
    timeout(Duration::from_secs(2), token.cancelled())
        .await
        .unwrap();
}

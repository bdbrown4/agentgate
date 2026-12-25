//! HTTP/1 listener shared by the two local gateway commands.
use agentgate_connect::AgentGateway;
use axum::{body::Body, extract::ConnectInfo};
use hyper::{server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::{convert::Infallible, net::SocketAddr, sync::Arc, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream},
    task::JoinSet,
    time::timeout,
};
use tokio_util::sync::CancellationToken;

type Failure = &'static str;
const HEADERS: Duration = Duration::from_secs(10);
// Connect declarations cap every upstream timeoutMs at one minute.
const DRAIN: Duration = Duration::from_secs(60);

async fn shutdown() -> Result<(), Failure> {
    let failed = "Could not install a shutdown signal handler.";
    #[cfg(unix)]
    {
        let mut signal = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .map_err(|_| failed)?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result.map_err(|_| failed),
            _ = signal.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await.map_err(|_| failed)
    }
}

async fn connection(
    transport: TcpStream,
    peer: SocketAddr,
    gateway: Arc<AgentGateway>,
    drain: CancellationToken,
    header_timeout: Duration,
) {
    let service = service_fn(move |mut request: hyper::Request<hyper::body::Incoming>| {
        let gateway = gateway.clone();
        request.extensions_mut().insert(ConnectInfo(peer));
        async move { Ok::<_, Infallible>(gateway.handle(request.map(Body::new)).await) }
    });
    let http = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(header_timeout)
        .serve_connection(TokioIo::new(transport), service);
    tokio::pin!(http);
    tokio::select! {
        _ = &mut http => {}
        _ = drain.cancelled() => {
            http.as_mut().graceful_shutdown();
            let _ = http.await;
        }
    }
}

async fn listen(
    listener: TcpListener,
    gateway: AgentGateway,
    stop: impl Future<Output = Result<(), Failure>>,
    header_timeout: Duration,
    deadline: Duration,
) -> Result<(), Failure> {
    let gateway = Arc::new(gateway);
    let drain = CancellationToken::new();
    let mut active = JoinSet::new();
    tokio::pin!(stop);
    let result = loop {
        tokio::select! {
            biased;
            signal=&mut stop=>break signal,
            _=active.join_next(),if !active.is_empty()=>{},
            next=listener.accept()=>{
                match next{
                    Ok((stream, peer)) => {active.spawn(connection(stream,peer,gateway.clone(),drain.clone(),header_timeout));},
                    Err(e) if matches!(e.kind(),std::io::ErrorKind::ConnectionAborted|std::io::ErrorKind::ConnectionReset|std::io::ErrorKind::Interrupted)=>continue,
                    Err(_)=>break Err("The gateway listener could not accept a connection."),
                }
            }
        }
    };
    drop(listener);
    drain.cancel();
    // A notification stream can otherwise keep graceful_shutdown() pending indefinitely.
    gateway.mcp.close_all();
    timeout(deadline, async {
        while active.join_next().await.is_some() {}
    })
    .await
    .map_err(|_| "Timed out waiting for in-flight gateway requests.")?;
    result
}

pub(super) async fn serve(gateway: AgentGateway, endpoint: SocketAddr) -> Result<(), Failure> {
    let listener = TcpListener::bind(endpoint)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AddrInUse => "The listen address is already in use.",
            _ => "Cannot bind the requested listen address.",
        })?;
    println!("AgentGate Connect listening on {endpoint}");
    listen(listener, gateway, shutdown(), HEADERS, DRAIN).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use agentgate_connect::gateway::Options;
    use serde_json::{Value, json};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        sync::Notify,
    };
    const LIMIT: Duration = Duration::from_secs(5);

    #[tokio::test]
    async fn stop_closes_the_idle_event_stream_but_keeps_an_active_tool_call() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let site = format!("http://{}", listener.local_addr().unwrap());
        let url = format!("{site}/mcp");
        let mut gateway = AgentGateway::new(Options::site("Fixture", site)).unwrap();
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let (started, finish) = (entered.clone(), release.clone());
        gateway
            .tool(json!({"name":"wait","public":true}), move |_, _| {
                let (started, finish) = (started.clone(), finish.clone());
                async move {
                    started.notify_one();
                    finish.notified().await;
                    Ok(json!({"finished":true}))
                }
            })
            .unwrap();
        let shutdown = CancellationToken::new();
        let signal = shutdown.clone();
        let task = tokio::spawn(listen(
            listener,
            gateway,
            async move {
                signal.cancelled().await;
                Ok(())
            },
            HEADERS,
            LIMIT,
        ));

        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(LIMIT)
            .build()
            .unwrap();
        let init=client.post(&url).json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}))
            .send().await.unwrap();
        assert_eq!(init.status(), 200);
        let sid = init.headers()["mcp-session-id"].to_owned();
        let mut notifications = client
            .get(&url)
            .header("mcp-session-id", sid)
            .header("accept", "text/event-stream")
            .send()
            .await
            .unwrap();
        assert_eq!(notifications.status(), 200);
        assert!(notifications.chunk().await.unwrap().is_some());

        let call = tokio::spawn(
            client
                .post(&url)
                .json(
                    &json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"wait"}}),
                )
                .send(),
        );
        timeout(LIMIT, entered.notified()).await.unwrap();
        shutdown.cancel();
        assert!(notifications.chunk().await.unwrap().is_none());
        assert!(!task.is_finished());
        release.notify_one();
        let response = call.await.unwrap().unwrap();
        assert_eq!(response.status(), 200);
        let contents = response.json::<Value>().await.unwrap();
        assert_eq!(
            contents["result"]["structuredContent"]["finished"], true,
            "{contents}"
        );
        task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn stalled_headers_and_body_end_independently_of_handler_time() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let socket = listener.local_addr().unwrap();
        let short = Duration::from_millis(150);
        let gateway = AgentGateway::new(Options {
            body_read_timeout: Some(short),
            ..Options::site("Fixture", format!("http://{socket}"))
        })
        .unwrap();
        let stop = CancellationToken::new();
        let signal = stop.clone();
        let task = tokio::spawn(listen(
            listener,
            gateway,
            async move {
                signal.cancelled().await;
                Ok(())
            },
            short,
            LIMIT,
        ));
        for (header, tail) in [
            (true, "Content-Type: "),
            (
                false,
                "Content-Type: application/json\r\nContent-Length: 42\r\n\r\n{",
            ),
        ] {
            let mut partial = TcpStream::connect(socket).await.unwrap();
            partial
                .write_all(
                    format!("POST /mcp HTTP/1.1\r\nHost: {socket}\r\nConnection: close\r\n{tail}")
                        .as_bytes(),
                )
                .await
                .unwrap();
            let mut reply = Vec::new();
            timeout(LIMIT, partial.read_to_end(&mut reply))
                .await
                .unwrap()
                .unwrap();
            assert!(
                reply.starts_with(b"HTTP/1.1 408") || header && reply.is_empty(),
                "{:?}",
                String::from_utf8_lossy(&reply)
            );
        }
        stop.cancel();
        task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn stuck_service_cannot_delay_shutdown_indefinitely() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let socket = listener.local_addr().unwrap();
        let mut gateway =
            AgentGateway::new(Options::site("Fixture", format!("http://{socket}"))).unwrap();
        let entered = Arc::new(Notify::new());
        let started = entered.clone();
        gateway
            .tool(json!({"name":"stall","public":true}), move |_, _| {
                let started = started.clone();
                async move {
                    started.notify_one();
                    std::future::pending().await
                }
            })
            .unwrap();
        let stop = CancellationToken::new();
        let signal = stop.clone();
        let task = tokio::spawn(listen(
            listener,
            gateway,
            async move {
                signal.cancelled().await;
                Ok(())
            },
            HEADERS,
            Duration::from_millis(50),
        ));
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(LIMIT)
            .build()
            .unwrap();
        let call=tokio::spawn(client.post(format!("http://{socket}/mcp")).json(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"stall"}})).send());
        timeout(LIMIT, entered.notified()).await.unwrap();
        stop.cancel();
        assert!(
            timeout(LIMIT, task)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err()
                .contains("Timed out")
        );
        assert!(call.await.unwrap().is_err());
    }
}

# AgentGate SDKs

Each of the five directories contains a gateway and Doctor implemented in
that language. Choose the application runtime you already use. Any Doctor
can check another SDK's public gateway over HTTP. The optional
[Connect process](../docs/connect.md) lets you keep a service on a separate
port when that suits your deployment. The [installation table](https://bdbrown4.github.io/agentgate/docs/languages/#install-a-release)
lists the released library and Doctor commands for each runtime.

Each SDK includes a [read-only contract runner](../docs/contract-testing.md) for MCP, WebMCP and A2A.

| Walkthrough | Package | Gateway source | Doctor source |
| --- | --- | --- | --- |
| [TypeScript](https://bdbrown4.github.io/agentgate/docs/quickstart/) | [`@bdbrown4/agentgate`](typescript/package.json) | [Fetch and Node.js](typescript/src/gateway.ts) | [`probeSite`](typescript/src/doctor.ts) |
| [Python](https://bdbrown4.github.io/agentgate/docs/native-python/) | [`agentgate-connect`](python/) | [ASGI](python/src/agentgate_connect/gateway.py) | [`Doctor`](python/src/agentgate_connect/doctor.py) |
| [.NET](https://bdbrown4.github.io/agentgate/docs/native-dotnet/) | [`AgentGate.Connect`](dotnet/) | [ASP.NET Core](dotnet/AgentGate.Connect/AgentGateway.cs) | [`Doctor`](dotnet/AgentGate.Connect/Doctor.cs) |
| [Go](https://bdbrown4.github.io/agentgate/docs/native-go/) | [`github.com/bdbrown4/agentgate/sdks/go`](go/) | [net/http](go/gateway/gateway.go) | [`doctor`](go/doctor/doctor.go) |
| [Rust](https://bdbrown4.github.io/agentgate/docs/native-rust/) | [`agentgate-connect`](rust/) | [Axum](rust/src/gateway/mod.rs) | [`Doctor`](rust/src/doctor/mod.rs) |

[Run the same $20 quote](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote) in any language or [compare SDK APIs](../docs/language-reference.md). For example, you can host the gateway in Python and check it from Go.

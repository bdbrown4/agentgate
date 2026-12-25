# AgentGate SDKs

**Looking for TypeScript?** The original SDK lives in [`src/`](../src/) at the repository root. Its [public API](../src/index.ts) exports `createAgentGateway` to serve requests and `probeSite` to run Doctor. Install it with `npm install @bdbrown4/agentgate`.

Each SDK runs its gateway and Doctor in its own language. The four directories here contain the independently versioned AgentGate Connect previews. They run without Node.js or a TypeScript service.

| Walkthrough | Package | Gateway source | Doctor source |
| --- | --- | --- | --- |
| [TypeScript](https://bdbrown4.github.io/agentgate/docs/quickstart/) | [`@bdbrown4/agentgate`](../package.json) | [Fetch and Node.js](../src/gateway.ts) | [`probeSite`](../src/doctor.ts) |
| [Python](https://bdbrown4.github.io/agentgate/docs/native-python/) | [`agentgate-connect`](python/) | [ASGI](python/src/agentgate_connect/gateway.py) | [`Doctor`](python/src/agentgate_connect/doctor.py) |
| [.NET](https://bdbrown4.github.io/agentgate/docs/native-dotnet/) | [`AgentGate.Connect`](dotnet/) | [ASP.NET Core](dotnet/AgentGate.Connect/AgentGateway.cs) | [`Doctor`](dotnet/AgentGate.Connect/Doctor.cs) |
| [Go](https://bdbrown4.github.io/agentgate/docs/native-go/) | [`github.com/bdbrown4/agentgate/sdks/go`](go/) | [net/http](go/gateway/gateway.go) | [`doctor`](go/doctor/doctor.go) |
| [Rust](https://bdbrown4.github.io/agentgate/docs/native-rust/) | [`agentgate-connect`](rust/) | [Axum](rust/src/gateway/mod.rs) | [`Doctor`](rust/src/doctor/mod.rs) |

[Run the same $20 quote](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote) in any language or [compare SDK APIs](../docs/language-reference.md). For example, you can host the gateway in Python and check it from Go.

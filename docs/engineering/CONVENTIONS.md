# Engineering conventions

Start with the [local checks for your SDK](../../CONTRIBUTING.md#check-a-change-locally).
If a change is visible on the wire, describe the request and the observable
result in a [shared fixture](../../connect/README.md). Keep the implementation
in the language that runs it.

## Follow one request

| SDK | MCP entry point | What to look for |
| --- | --- | --- |
| [TypeScript](../../sdks/typescript/src/surfaces/mcp.ts) | `mountMcp` | Narrow unknown JSON at the edge. Keep session ownership, transport and tool execution separate. Prefer a discriminated result when callers need different fields. |
| [Python](../../sdks/python/src/agentgate_connect/mcp.py) | ASGI request handler | Type the boundary. Use a small dataclass for state with a clear lifetime. Let cancellation propagate after cleanup. |
| [.NET](../../sdks/dotnet/AgentGate.Connect/AgentGateway.Mcp.cs) | ASP.NET endpoint | Pass the caller's token through cancellable work. Await writers before completing the response and dispose resources where ownership ends. |
| [Go](../../sdks/go/gateway/mcp.go) | HTTP handler | Pass `context.Context` explicitly. Keep per-call work off the shared gateway. Copy a mutable value before adding request-specific fields. |
| [Rust](../../sdks/rust/src/gateway/mcp.rs) | Axum handler | Borrow input while decoding. Own only the state needed across a wait or task handoff. Represent exclusive outcomes with enums and handle errors through `Result`. |

A transport owns headers, framing, request IDs and cancellation. The gateway
determines which capability the caller may use. The application owns pricing,
fulfillment and other business decisions. Store adapters implement the atomic
operations on which the gateway relies.

## Review the decisions that can change an outcome

1. **Before execution**, authenticate, check visibility, then validate the
   visible tool's arguments. Compare an inaccessible tool with a missing one.
   Compare the entire error as well as the number of handler calls.
2. **Across a wait**, keep the original principal, operation, terms and attempt
   together. Check ownership again before a guarded effect. Cleanup must only
   release resources belonging to that attempt.
3. **After dispatch**, a timeout can mean a lost reply. Preserve the evidence
   and use the provider's status lookup. Retry only an operation known to be
   safe to repeat. See [recovery contracts](../transactions.md).
4. **On exit**, exercise success, failure and cancellation. Check timers,
   streams, child processes, held capacity and replay behavior. Redact private
   data before it reaches a public response or report.

## Keep the next change small

- Give a helper one decision or resource lifetime. Prefer names such as
  `release_hold` to generic verbs such as `process`. Explain the invariant or
  failure that requires the code. Keep straightforward code self-explanatory.
- Share examples and expected outcomes across languages. Keep the native
  error model and public signatures. Add dependencies only for a demonstrated
  need and describe their cost in the pull request.
- Separate mechanical formatting from behavior changes. Change the source of
  a generated asset and run its generator. Keep release archives intact.
- Update the user-facing example and its [executable check](../../site/README.md#verify-the-examples).
  Say which package, operating system and stores you tested, and what you
  skipped. Use synthetic data and throwaway services.

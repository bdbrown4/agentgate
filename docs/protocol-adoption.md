# Protocol adoption policy

**Define your capabilities once. Expose them through the protocols agents already use.**

AgentGate integrates existing protocols so your application can keep its
business rules in one place. Start with the client you need to reach and the
action it needs to take. Enable only the interfaces that serve that purpose.

For example, a store can use the same pricing function in an MCP tool and
an A2A message handler. A compatible browser can call the MCP tool through
WebMCP. The store still decides who gets a quote, how long it lasts and
whether checkout needs approval. Adding a way to ask for a price grants no
permission to place an order.

## How we classify protocols

| Adoption | What earns this classification | What it means for you |
| --- | --- | --- |
| Stable | An established specification, independent implementations in use and repeatable interoperability tests for the documented workflows. | Choose a tested revision and check the limits below. |
| Experimental | A public specification, an implementation or provider to work with and a working AgentGate integration. The spec, client support or verification coverage is still evolving. | Test the exact browser, client or provider you intend to use. Keep a fallback. |
| Under consideration | A concrete use case and evidence of demand warrant evaluation. | No adapter ships at this stage. There is no release commitment. |
| Unsupported | The workflow falls outside the SDK’s scope or lacks evidence of demand, interoperability or maintainability. | AgentGate provides no adapter or compatibility guarantee. |

Adoption describes **which protocol workflows we recommend**.
[Feature maturity](support.md) describes **the SDK contract we maintain**. For
example, A2A has verified client interoperability and its SDK integration
is labeled Supported. The discovery helpers have a Stable API even while
the AI Catalog format evolves. These classifications leave the SDK’s
[versioning commitments](support.md#versioning) unchanged.

## Connecting agents

| Protocol or format | Adoption | Choose it when… |
| --- | --- | --- |
| MCP | Stable | A client needs to discover and call tools, read resources or retrieve prompts over Streamable HTTP. |
| A2A | Stable | Another agent needs to message a service, stream a response or track a task over JSON-RPC. |
| WebMCP | Experimental | A browser agent needs tools or forms tied to the page a person has open. |
| AI Catalog | Experimental | A client needs a machine-readable index of the services available on a site. |

### MCP

The [Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28)
adapter serves five revisions. [Official client tests](../sdks/typescript/test/compact-client.test.ts)
exercise `2026-07-28` and `2025-11-25`. The three older revisions stay
available for compatibility with less client coverage. Modern clients use
`server/discover`. AgentGate does not implement `subscriptions/listen`.
Check the [revision matrix](compatibility.md#matrix) and
[try a tool call](https://bdbrown4.github.io/agentgate/docs/mcp/) with the
revision your client supports.

### A2A

The [Agent2Agent](https://a2a-protocol.org/latest/specification/) adapter
uses `A2A-Version: 1.0` to select 1.0. With no header, it serves 0.3.
[Official SDK tests](../sdks/typescript/test/independent-clients.test.ts) cover messaging
and task retrieval on both versions, plus streaming on 1.0. Use polling
or streaming for updates. Push notifications are outside this implementation.
Start by [publishing a skill](https://bdbrown4.github.io/agentgate/docs/a2a/).
[Federation](federation.md) lets you connect selected upstream MCP tools
and A2A services with separate limits on outbound operations.

### WebMCP

The [browser proposal](https://webmachinelearning.github.io/webmcp/) is
evolving. AgentGate’s Preview integration offers
[script registration and form annotations](storefront.md). The [browser evidence](compatibility.md#how-the-journeys-were-driven)
distinguishes a test page that supplies the API from a browser with native
support enabled. Keep the ordinary form usable when the API is absent.

### AI Catalog and other discovery documents

[AI Catalog 0.9](https://ai-catalog.io/spec/) is a release candidate.
AgentGate publishes it by default at `/.well-known/ai-catalog.json`.
Use [discovery links](guides.md) to give clients direct paths as well.
The public MCP connection card is [checked against the server card schema](../sdks/typescript/test/server-card-schema.test.ts).
The caller-specific tool card describes what that caller can access.
Guides such as `llms.txt` and `agents.md` help readers find those services.

## Commerce and payments

These adapters are opt-in. The [payment matrix](payments.md#capability-matrix)
lists the exact revisions, host responsibilities and limitations. Local
tests use simulations. Your payment provider handles settlement.

| Protocol or format | Adoption | Scope and evidence |
| --- | --- | --- |
| UCP | Experimental | [Universal Commerce Protocol](https://ucp.dev/2026-08-25/specification/overview/), shopping subset. [Catalog and transport tests](../sdks/typescript/test/ucp.test.ts), [merchant controls](../sdks/typescript/test/ucp-commerce.test.ts) and [limits](ucp.md). |
| ACP | Experimental | [Agentic Commerce Protocol](https://www.agenticcommerce.dev/) merchant checkout sessions, revision `2026-04-17`. [Session tests](../sdks/typescript/test/payments-acp.test.ts) |
| AP2 | Experimental | [Agent Payments Protocol](https://github.com/google-agentic-commerce/AP2) v0.2 concepts in [AgentGate’s flat merchant profile](native-checkout.md#require-ap2-consent). The SDK verifies checkout and payment presentations and issues receipts. Nested delegation and concatenated credentials are unsupported. [Mandate tests](../sdks/typescript/test/payments-ap2.test.ts) |
| MPP | Experimental | [Machine Payments Protocol](https://mpp.dev/protocol) one-time charges for HTTP resources or MCP tools. Recurring charges and wallets are outside this integration. [Charge tests](../sdks/typescript/test/payments-mpp.test.ts) |

## Supporting standards

These apply across integrations. Choose them according to your application’s
identity and data requirements.

- **Authentication** uses Stable SDK interfaces for
  [OAuth authorization codes with PKCE](oauth-state.md), external JWT verification and token
  introspection. Review [permissions](permissions.md) for each operation.
- **[OpenAPI import](openapi.md)** maps selected API operations to tools.
  Importing a description does not establish compatibility with a protocol.
- **[Schema validation](validation.md)** covers a documented JSON Schema
  subset and lets you supply a Standard Schema validator.

## Proposing a protocol

Open a [GitHub issue](https://github.com/bdbrown4/agentgate/issues) with
the workflow, a specification revision and a client or service that needs
it. Show what the existing integrations cannot express. A reproducible
example with sample data helps maintainers assess the proposal.

Before shipping an experiment, maintainers identify the supported role,
review permissions and side effects, test success and failure paths, and
document the limits. To move to Stable, we also look for independent use,
repeatable tests with an external implementation and a way to maintain
compatibility as revisions change. A vendor badge alone cannot demonstrate
interoperability.

We record decisions through the [project review process](../GOVERNANCE.md)
and update this guide and the [compatibility matrix](compatibility.md) as
evidence changes. A revision that needs to be retired follows the
[release policy](support.md#versioning).

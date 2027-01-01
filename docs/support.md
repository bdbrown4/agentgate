# Support and compatibility

Use this page to check the SDK contracts you can rely on when upgrading.
The [protocol adoption policy](protocol-adoption.md) explains which workflows
we recommend and what qualifies a protocol for inclusion. The
[protocol matrix](compatibility.md) names the revisions and clients tested.
The [changelog](../CHANGELOG.md) records release changes.

Each SDK has its own version and release process. This checkout contains
TypeScript **4.4.0** and AgentGate Connect **1.4.0** for Python, .NET,
Go and Rust. Check the documentation version and the
[upgrade steps for your release](migration.md) before switching an existing gateway.
[Choose your language](https://bdbrown4.github.io/agentgate/docs/languages/)
for installation and source instructions, or use the [side-by-side reference](language-reference.md)
to find a counterpart for a particular export.

The version identifies a package. The table describes individual integration
contracts. The 1.x gateways and Doctor engines have shared interoperability
tests and less production history than the TypeScript implementation.
Use the [comparison results](compatibility.md#agentgate-connect) to choose
which application-specific checks to run. Shopping and payment integrations
remain experimental in every language.

## Feature maturity

| Area | Status | What an application can rely on |
| --- | --- | --- |
| Fetch gateway, adapters and tool registration | Stable | Public entry points, handler contracts and explicit access declarations |
| MCP, discovery helpers and public guides | Stable | SDK APIs and advertised contracts for the [tested revisions](compatibility.md). Draft document formats may gain fields. |
| Authentication, scopes, approvals and state | Stable | Public integration interfaces and documented defaults. Review [deployment requirements](deployment.md) when sharing state. |
| TypeScript Doctor, efficiency and compact responses | Stable | Documented options, exit codes, report fields and tool response modes |
| [AgentGate Connect](connect.md) | Supported | In-process public gateways and separate private services in all five languages. Each CLI accepts Connect JSON configuration v1. The supplied Docker image uses Node. Pin and review each package separately. |
| [Read-only contracts](contract-testing.md) | Supported | Native runners compare an explicit result and observed state. Browser automation belongs to the host. WebMCP provider availability varies. |
| [Transaction contracts](transactions.md) | Supported | Atomic admission and lookup-only recovery use shared, durable conditional writes. Individual payment integrations retain their own maturity and approval requirements. |
| [MCP connection analytics](mcp-analytics.md) | Supported | Optional local snapshots and application-owned callbacks with the same six fields across all five gateways. |
| [Native Doctor](native-doctor.md) | Supported | Independent website and stdio checks, report schema 1, authorized functional cases, cross-origin and UCP checks, and release baselines. See the [comparison](native-doctor.md#how-this-compares-with-the-typescript-doctor) for the tested behavior. |
| [Search quality](search-quality.md) | Supported | All five Doctors score recorded IDs offline. Reviewed local stdio cases require an explicit tool allowlist. |
| [Release review](release-review.md) | Preview | Opt-in Doctor baselines, private policy reports and federation inventory. Pin the CLI and report format used for a release decision. |
| A2A | Supported | Current and legacy clients use [specific negotiated revisions](compatibility.md). [Reply helpers](a2a-reply.md) honor requested text and JSON modes. |
| [Federation](federation.md) | Supported | Named MCP tools and A2A services with operator controls. See the [Connect examples](native-federation.md) for transport choices in Python, .NET, Go and Rust. Verify each upstream contract when it changes. |
| WebMCP | Preview | Browser support and the proposal can change. Keep an ordinary browser path and test discovery in your target browsers. |
| [MCP Registry](mcp-registry.md) | Preview | Remote-only manifest generation, local validation and opt-in Doctor lookup for the official registry. The upstream service is in preview. |
| [Universal Commerce Protocol](ucp.md) | Experimental | Optional shopping routes on REST and MCP. Pin platform profiles and test the merchant callbacks independently. |
| ACP, AP2 and MPP | Experimental | Optional [payment adapters](payments.md) implement the listed roles and snapshots. Verify provider behavior separately before accepting real transactions. |

Stable describes the SDK contract. It cannot guarantee a third party's
protocol, service availability, browser behavior or a security audit.
Supported means there is interoperability coverage for the named revisions.
Preview and experimental integrations need additional host testing.

## Release policy

Each registry distributes its own package. See [install a release](https://bdbrown4.github.io/agentgate/docs/languages/#install-a-release)
for npm, PyPI, NuGet, Go and crates.io. The [release guide](../connect/RELEASING.md)
describes how the Connect artifacts are built and verified.

### TypeScript and the GitHub Packages mirror

Install [`@bdbrown4/agentgate` from npm](https://www.npmjs.com/package/@bdbrown4/agentgate)
with `npm install @bdbrown4/agentgate`. Starting with 3.0.0, the
[GitHub Packages mirror](https://github.com/bdbrown4/agentgate/packages)
uses the same published archives. GitHub requires
[registry authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry)
even for public npm packages. Standard npm installs need no registry changes.

The [mirror workflow](https://github.com/bdbrown4/agentgate/actions/workflows/mirror.yml)
checks the public npm registry hourly. Maintainers can also run it on
`main` after npm approval. It checks each release against the corresponding
`v` tag and npm checksum. A staged version stays off the mirror until it
appears on public npm. Run `node --experimental-strip-types scripts/mirror-npm.ts`
from a checkout with release tags for a read-only check of the source archives.

## Versioning

- Patch releases fix behavior within the documented contract. Minor
  releases can add options, fields, checks and protocol revisions. Consumers
  should ignore unknown fields and match Doctor checks by ID. Check counts
  and diagnostic prose can change.
- Breaking changes to documented public APIs, including a stricter default
  that prevents existing tools from registering, require a major release.
  Maturity labels do not waive this rule. Internal modules, sample data
  and generated script formatting are implementation details.
- For planned removals, document the replacement and migration in the
  changelog before removing the API in a later major. Keep previous protocol
  versions selectable when adding a new revision where practical. Record
  any withdrawals, external incompatibilities and required upgrades.
- Payment adapters ship with each SDK. The [TypeScript subpath](payments.md)
  is `@bdbrown4/agentgate/payments`. See [Connect payments](native-payments.md)
  for the other four SDKs.
  Adding a new payment revision does not require existing applications to
  adopt it. Treat a change to an external provider or settlement policy as
  a separate rollout decision.

## Upgrade checks

For a TypeScript gateway, run `agentgate check` against the trusted local
configuration. For a [standalone Connect gateway](connect.md), validate the
configuration with `connect <file> --validate`. In any language, test public
and scoped tools with your own fixtures, then run [Doctor](doctor.md) on the
deployed site. A website check inspects discovery and contracts without
executing business tools.

For local MCP servers, TypeScript CLI 3.10.0 introduced [stdio metadata checks](doctor.md#check-a-local-stdio-server).
Starting in 3.11.0, omitted optional hints count as defaults and
[functional cases](doctor.md#run-functional-cases-over-stdio) require both
`--cases` and `--allow-tools`. Existing metadata commands still make zero tool calls.

For read-only tools, [compare the result and business state](contract-testing.md)
before and after each call. For stateful integrations, [test concurrent workers and recovery](transactions.md) in an isolated environment.
Verify consent, provider responses and reconciliation in a sandbox.
After deployment, separate known probes from other [MCP activity](mcp-analytics.md).

# AgentGate documentation

Choose an [SDK and install Doctor](https://bdbrown4.github.io/agentgate/docs/languages/)
or [follow a request](native-protocols.md) from discovery to a $20 quote.

| I want to… | Read |
| --- | --- |
| Start in my application | [TypeScript](../site/guides/quickstart.md) · [Python](native-python.md) · [.NET](native-dotnet.md) · [Go](native-go.md) · [Rust](native-rust.md) |
| Compare APIs or use a separate process | [SDK reference](language-reference.md) · [Connect](connect.md) |
| Decide what each caller can see | [Permissions](permissions.md) · [Identity](native-identity.md) · [Approvals](approver-integration.md) |
| Inspect a deployment | [Doctor](doctor.md) · [Native Doctor](native-doctor.md) · [Release review](release-review.md) |
| Check whether a search finds the right products | [Search quality](search-quality.md) · [Example data](../examples/search-quality/) |
| Check one quote over MCP, WebMCP and A2A | [Read-only contract tests](contract-testing.md) |
| Prevent two routes from starting the same purchase | [Transaction and recovery contracts](transactions.md) · [Deployment](deployment.md) |
| Distinguish discovery, listings and tool calls | [MCP operation counts](mcp-analytics.md) · [Data boundaries](data-boundaries.md) |
| Understand the storefront | [Production walkthrough](rustbelt-bakehouse.md) · [Catalogs and forms](storefront.md) |
| Diagnose a 401, missing tool, timeout or empty listing | [Troubleshooting](troubleshooting.md) · [Configuration by language](native-configuration.md) |
| Upgrade safely | [Migration](migration.md) · [Support](support.md) · [Compatibility](compatibility.md) · [Changelog](../CHANGELOG.md) |

Contributing code? [Follow a request through the SDKs](engineering/CONVENTIONS.md),
[read the SDK review](engineering/SDK-REVIEW.md) or
[choose the local checks](../CONTRIBUTING.md#check-a-change-locally).

## Editing the guides

The [site](../site/README.md) builds these technical guides and the
[introductory and framework guides](../site/guides/) into HTML and Markdown.
Run `npm run pages:build` and `npm run pages:test` from the repository root
after installing the workspace and site dependencies. See [how the examples are checked](../site/README.md#verify-the-examples) for the difference between a code excerpt and a tested workflow.

The [archive](archive/README.md) contains early designs and project records.
For a previous release’s documentation, use the version selector on the
[published site](https://bdbrown4.github.io/agentgate/docs/).

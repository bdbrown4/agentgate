# Integration examples

For a first gateway in any of the five languages, follow the
[same bakery quote](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote).
The projects here show how to fit AgentGate into a TypeScript application.

| Goal | Example |
| --- | --- |
| Mount the gateway in an existing server | [Express](express/README.md) or [Next.js App Router](next/README.md) |
| Decide which tools a caller can use | [Public catalog](public-catalog/gateway.ts) and [protected gateway](protected-production/gateway.ts) |
| Add a plugin or storage adapter | [Order notes and file store](extension/) or [library checkout](extension-library/gateway.ts) |
| Let a person approve a draft | [Merchant console](merchant-console/README.md) |
| Inspect shared state, identity and audit events | [Production reference](production/README.md) |
| Compare public tools and private policy before deployment | [Release review](../docs/release-review.md#try-the-example) |

The Express and Next.js projects install a locally built package. Follow
their setup instructions to generate it. The [demos](../demo/README.md)
include a hosted read-only server you can try without building anything.

# List a remote MCP server

A client that knows your domain can look up its AI Catalog. A client that
starts with a search can use a directory built from the
[official MCP Registry](https://modelcontextprotocol.io/registry/about).
You can support both with the same public connection card. A client can
still require a user to configure the server and approve the connection.

AgentGate helps prepare and verify the listing. The publisher controls
the account, proof of ownership and decision to submit. Installing the SDK
or starting a gateway never contacts the registry.

## Choose a server identity

Publish the application that runs the tools. For a remote server, an npm
package is optional. Set a stable name and version for the server so a
routine SDK upgrade leaves its public identity intact.

```ts
import { createAgentGateway, buildMcpConnectionCard, buildRegistryManifest } from '@bdbrown4/agentgate';

const gateway = createAgentGateway({
  site: {
    name: 'Kitchen Supply',
    url: 'https://shop.example.com',
    description: 'Search kitchen supplies and check the available pickup times.',
  },
  mcp: { serverInfo: { name: 'com.example.shop/storefront', version: '1.0.0' } },
});

const listing = buildRegistryManifest(buildMcpConnectionCard(gateway));
```

Use a domain you control in place of `shop.example.com`. HTTP or DNS
verification of that domain supports the reversed namespace
`com.example.shop`. For GitHub authentication, choose an authorized
`io.github.username` or organization namespace. See
[publisher authentication](https://modelcontextprotocol.io/registry/authentication).

## Start with the deployed card

These commands read the live connection card, generate a local manifest
and check its structure. Use a new directory to avoid replacing an
existing manifest.

```sh
curl -fsS https://shop.example.com/mcp/server-card -o card.json
npx @bdbrown4/agentgate registry export card.json > server.json
npx @bdbrown4/agentgate registry validate server.json
```

The two AgentGate commands read local UTF-8 JSON files up to 1 MiB.
Export writes JSON to standard output. A successful command exits 0,
an unsupported document exits 1, and usage, read or JSON parse errors
exit 2. The equivalent API is `buildRegistryManifest(card)`, which
throws a `TypeError` on an unsupported card, and
`validateRegistryManifest(listing)`, which returns either the first
error string or `null`.

### What gets published

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "com.example.shop/storefront",
  "description": "Search kitchen supplies and check the available pickup times.",
  "version": "1.0.0",
  "remotes": [
    { "type": "streamable-http", "url": "https://shop.example.com/mcp" }
  ]
}
```

AgentGate also preserves a supported title, website URL and icons.
Review all copy and URLs for public use. The export leaves protocol
revisions, gateway capabilities and the compatibility transport field
on the original connection card. Tool schemas belong on the tool card.

The offline check covers a deliberately small part of the
[registry schema](https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json).
It supports remote servers with fixed HTTPS URLs and DNS hostnames.
Prefer Streamable HTTP. Legacy SSE entries are accepted for compatibility.
For packages, headers, templated URLs, query strings or extensions, use the
[official publisher workflow](https://modelcontextprotocol.io/registry/remote-servers).
The local check cannot establish domain ownership, DNS resolution, endpoint
availability or acceptance by the registry.

## Verify and submit

1. Install the [official publisher](https://modelcontextprotocol.io/registry/quickstart).
   Review the generated file, then run `mcp-publisher validate server.json`.
   This command sends metadata to the registry's validation service.
2. Authenticate for your chosen namespace. With HTTP verification, serve
   only the public proof at `/.well-known/mcp-registry-auth` as plain text
   over HTTPS with status 200 and no redirect. Keep the signing key out of
   your code, builds, server configuration and logs.
3. When ready to make the metadata public, run
   `mcp-publisher publish server.json`. Confirm the name, version and
   remote in the returned record. Follow the registry's
   [versioning rules](https://modelcontextprotocol.io/registry/versioning)
   when the listing changes.
4. Compare the live site and the exact listing in CI.

```sh
npx @bdbrown4/agentgate doctor https://shop.example.com/ --domain-root --registry com.example.shop/storefront --json
```

The domain check follows the public catalog to the connection card,
including a card embedded in the catalog. It separately checks the
optional `/.well-known/mcp/server-card.json` alias. A gateway mounted
under `/api` may need a root route or rewrite for domain-only clients.
The [Server Card discovery draft](https://github.com/modelcontextprotocol/ext-server-card/blob/main/docs/discovery.md)
describes the catalog path. Keep the direct endpoint in human-readable
instructions for clients that need manual setup.

The registry check compares the named active listing with the selected
Streamable HTTP endpoint. A match establishes consistency. The registry
verifies the publisher's namespace and other publishers can also list a
URL. Review each publisher separately. Doctor never connects to an
endpoint supplied by the registry.

## Measure discovery

Use [anonymous counters](public-documents.md) to compare requests for
the catalog, both connection card paths, Markdown and MCP. Read these
as request totals. They cannot identify callers, establish the order
of visits or prove which tool a model selected. See the
[Doctor checks](doctor.md#domain-and-registry-discovery) for what a
client can discover before a user approves a connection.

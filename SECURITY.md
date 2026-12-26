# Security policy

## Supported versions

The current releases are [TypeScript 4.1.0](sdks/typescript/README.md) and
[AgentGate Connect 1.1.0](sdks/README.md) for Python, .NET, Go and Rust.
Each SDK has its own version. Please identify the language, package and
version in your report, including the Doctor CLI version if relevant.

Before upgrading TypeScript from 3.x, read the [4.0 migration guide](docs/migration.md#typescript-40-upgrade)
for changes to identity, approvals, shared stores and payments.

| Earlier TypeScript versions | Supported |
|---|---|
| 3.x | yes, see the [3.4.0 authentication changes](#340-security-update) |
| 2.x | yes |
| 1.x | security fixes only |
| < 1.0 | no |

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub's private reporting:
**Security → Report a vulnerability** on
https://github.com/bdbrown4/agentgate - or email the maintainer listed in
`sdks/typescript/package.json` if you cannot use GitHub advisories.

Include: the version, a description, a reproduction if you have one, and what
you think an attacker gains. You will get an acknowledgement, an assessment,
and credit in the advisory unless you prefer otherwise. We publish fixes
with upgrade guidance. Please keep reports private during coordination.

## 3.4.0 security update

Upgrade before relying on mandatory custom verification or serving
multiple users through the built-in OAuth server. Plan a coordinated
cutover and fresh authorization for existing grants. Read the
[migration checklist](docs/migration.md) and [release notes](CHANGELOG.md).
Older release lines do not include these changes.

## What is in scope

- Authentication and authorization bypasses (API keys, OAuth, scopes,
  tenants, approvals, task ownership).
- Reading another principal's data (tasks, approvals, files, catalogs).
- Injection into tool arguments, prompt or resource content that escapes its
  boundary.
- Denial of service through unbounded work, and resource or quota bypass.
- Leaking secrets into logs, errors, events or agent-visible content.

## Design principles that help you judge a finding

- Every surface (MCP, A2A, llms.txt, AI catalog, WebMCP) authenticates through
  the same middleware; anonymous access is explicit (`public: true` tools).
- Approval decisions are single-use (`StateStore.take` is atomic) and bound to
  one principal, tool and argument hash.
- Tasks are owned by the principal that created them; a lookup returns
  not-found, never someone else's task.
- Errors are generic unless `exposeErrors` is turned on.

Self-hosted deployments should keep `AGENTGATE_*` secrets in the environment,
not in code, and run behind TLS.

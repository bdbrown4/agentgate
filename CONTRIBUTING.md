# Contributing to AgentGate

The [five SDKs](sdks/README.md) each contain an application gateway and
Doctor in their own language. Start with the
[language guide](https://bdbrown4.github.io/agentgate/docs/languages/) and
run the checks for the part you change.

## Repository layout

| If you want to change… | Start here |
| --- | --- |
| A gateway, Doctor or package | [sdks/](sdks/README.md) contains one directory per language, including that SDK’s tests and package metadata. |
| Behavior shared by multiple SDKs | [connect/](connect/README.md) holds the contracts, installed clients and interoperability checks. Add a fixture that runs against each affected implementation. |
| An integration someone can copy | [examples/](examples/README.md) covers application code, plugins, stores and deployment examples. |
| A running demo | [demo/](demo/README.md) separates the browser storefront, hosted services and local examples. |
| A guide or the published site | [docs/](docs/README.md) holds the technical guides. [site/](site/README.md) builds Pages, the playground and the API reference. |
| Checks, builds or publication | [scripts/](scripts/) contains workspace utilities. [GitHub Actions](.github/workflows/) runs the build and release workflows. |

The repository root is a private npm workspace. It forwards `npm test` and
`npm run build` to the TypeScript package. `npm run typecheck` also checks
the shared examples and scripts. Run `npm run pack:typescript` at the root
to build a local tarball. The npm package name, import paths and `agentgate`
command remain unchanged. Use `npm run pack:examples` to refresh both
consumer projects and `npm run pack:examples:check` to compare their
installed files with a fresh pack.

## Setup

```bash
git clone https://github.com/bdbrown4/agentgate
cd agentgate
npm ci                 # Node 22.6+ with TypeScript stripping enabled
npm test               # unit tests
npm run typecheck
npm run build
```

Some tests need services (they skip when the environment variables are unset):

```bash
# Redis and PostgreSQL, e.g. from docker
export AGENTGATE_TEST_REDIS_URL=redis://127.0.0.1:6379
export AGENTGATE_TEST_POSTGRES_URL=postgres://user:***@127.0.0.1:5432/postgres
npm test
```

## Connect and native Doctor

The [Connect guide](docs/connect.md) walks through the same quote in all five
languages. Each native package has its own setup and tests in
[TypeScript](sdks/typescript/README.md), [Python](sdks/python/README.md), [.NET](sdks/dotnet/README.md),
[Go](sdks/go/README.md) and [Rust](sdks/rust/README.md).

For a change to the shared contract, add a case to
[Doctor conformance](connect/doctor-conformance.py) or the
[service matrix](connect/conformance.mjs). The [Connect workflow](.github/workflows/connect.yml)
shows how to build the CLIs and run both suites from packaged artifacts.
Keep tests local and use synthetic data. Do not point cases at a live business.

## What to work on

- Bugs: open an issue with the version, the surface (MCP, A2A, llms.txt, ...)
  and a minimal reproduction.
- Protocol support: read `docs/compatibility.md` first - it records what is
  served, what is verified and with which client.
- Extension points: the conformance kit (`examples/extension/conformance/`)
  is the contract for `StateStore` adapters.

## Ground rules

- **Zero runtime dependencies** in the TypeScript gateway. The native SDKs
  use their own manifests and language-specific MCP libraries.
- **Fail closed.** If authorization state is unavailable, refuse the call and
  write nothing.
- **Never log secrets.** Key values, tokens and approval codes stay out of
  output, errors and events.
- **Keep the tests real.** No mocks where a real client or service can run;
  a passing test must mean the surface answered.
- **Small commits**, each one green: `npm test && npm run typecheck`.

## Pull requests

1. Fork, branch from `main`, make the change.
2. Add or update tests - a behavior change without a test is not done.
3. Update docs when the public surface changes (`README.md`, `docs/`,
   `CHANGELOG.md` under "Unreleased").
4. Open the PR using the template; say what you ran.

Maintainers review for correctness, compatibility with the supported protocol
versions, and the ground rules above. See `GOVERNANCE.md` for how decisions are
made.

# Contributing to AgentGate

The [five SDKs](sdks/README.md) each contain an application gateway and
Doctor in their own language. Start with the
[language guide](https://bdbrown4.github.io/agentgate/docs/languages/) and
run the checks for the part you change. The [engineering conventions](docs/engineering/CONVENTIONS.md)
trace one MCP call in each SDK and explain the invariants to preserve.

## Repository layout

| If you want to change… | Start here |
| --- | --- |
| A gateway, Doctor or package | [sdks/](sdks/README.md) contains one directory per language, including that SDK’s tests and package metadata. |
| Behavior shared by multiple SDKs | [connect/](connect/README.md) holds the contracts, installed clients and interoperability checks. Add a fixture that runs against each affected implementation. |
| An integration someone can copy | [examples/](examples/README.md) covers application code, plugins, stores and deployment examples. |
| A running demo | [demo/](demo/README.md) separates the browser storefront, hosted services and local examples. |
| A guide or the published site | [docs/](docs/README.md) holds the technical guides. [site/](site/README.md) builds Pages, the playground and the API reference. |
| Checks, builds or publication | [scripts/](scripts/) contains workspace utilities. [GitHub Actions](.github/workflows/) runs the build and release workflows. |

## Check a change locally

Clone [the repository](https://github.com/bdbrown4/agentgate) and choose the
row for your change. Each row starts in the directory shown. For Python,
activate a fresh virtual environment first. You can run one SDK's tests
without setting up all five toolchains.

| SDK or site | Directory | Setup | Local checks |
| --- | --- | --- | --- |
| TypeScript | repository root | Node.js 22.6+ and `npm ci` | `npm run typecheck`, `npm test`, `npm run build` |
| Python | [sdks/python](sdks/python/) | Python 3.11+ and `python -m pip install -e ".[example,test,storage]"` | `python -m pytest -q` |
| .NET | [sdks/dotnet](sdks/dotnet/) | .NET 10 SDK | `dotnet build Checks -c Release -warnaserror`, `dotnet format AgentGate.Connect --verify-no-changes --no-restore`, `dotnet run --project Checks -c Release --no-build` |
| Go | [sdks/go](sdks/go/) | Go 1.26+ | `gofmt -l .`, `go vet ./...`, `go test ./...` |
| Rust | [sdks/rust](sdks/rust/) | Stable Rust, rustfmt, Clippy and a C toolchain | `cargo fmt --check`, `cargo clippy --locked --all-features --all-targets -- -D warnings`, `cargo test --locked --all-features` |
| [Documentation site](site/README.md) | repository root with release tags | Node.js 22, `npm ci`, `npm ci --prefix site` | `npm run pages:build`, `npm run pages:test` |

For Python changes, install the [development checks](sdks/python/requirements-quality.txt)
in the same environment from `sdks/python`. Check both platform targets because
Doctor launches and cleans up local servers differently on Windows and Unix.

```sh
python -m pip install -r requirements-quality.txt
python -m ruff format --check src tests/test_public_api.py
python -m ruff check src tests/test_public_api.py
python -m mypy --check-untyped-defs --platform linux src tests/test_public_api.py
python -m mypy --check-untyped-defs --platform win32 src tests/test_public_api.py
```

The type checks include [small consumer examples](sdks/python/tests/test_public_api.py)
so a type-only change cannot silently narrow the plugin constructor. Run
process lifecycle tests on the operating system you change.

The root npm workspace runs the TypeScript and extension tests.
`npm run typecheck` includes shared examples and scripts. To inspect the npm
tarball alone, run `npm run pack:typescript` at the root. To test a change
in the [Express](examples/express/) and [Next.js](examples/next/) examples,
run these two commands in order from the root after `npm ci`.

```sh
npm run pack:examples
npm run pack:examples:check
```

The first command installs a local build into both examples. The second
compares their installed files with a fresh pack. Rerun both after SDK
changes, even when the package version stays the same.

Use disposable databases with synthetic data for storage tests. TypeScript
skips the relevant cases when `AGENTGATE_TEST_REDIS_URL` and
`AGENTGATE_TEST_POSTGRES_URL` are unset. With both set in your shell,
run `npm run test:services` and check the skipped count. Use a local C
toolchain with `go test -race ./...` when changing Go concurrency.

## Check behavior across SDKs

Start with a test in the affected language. If the behavior is shared,
add a case to the [cross-language runners](connect/README.md). For example,
a change to MCP tool visibility belongs in the
[gateway checks](connect/gateway-conformance.py). A change to the way Doctor
recognizes a website belongs in the [report matrix](connect/doctor-matrix.py).

The [Connect workflow](.github/workflows/connect.yml) builds and installs
each package before exercising the matrix. Use its setup for a full local
run or let CI run the rest. State which checks you ran and any limits in
your pull request. Keep all test traffic local and use synthetic data.

## What to work on

- For a bug, include the SDK, version, affected surface and a minimal
  reproduction. Report sensitive issues through the [security process](SECURITY.md).
- For protocol changes, read the [compatibility matrix](docs/compatibility.md)
  to see which revisions and clients are covered.
- For a `StateStore` adapter, start with the
  [conformance kit](examples/extension/conformance/).

## Ground rules

- **Zero runtime dependencies** in the TypeScript gateway. The native SDKs
  use their own manifests and language-specific MCP libraries.
- **Fail closed.** If authorization state is unavailable, refuse the call and
  write nothing.
- **Never log secrets.** Key values, tokens and approval codes stay out of
  output, errors and events.
- **Test the boundary.** Exercise the actual client or adapter against an
  isolated service. Simulate payments and check both the reply and its effects.
- **Keep commits focused.** Separate mechanical formatting from behavior
  changes. Run the checks for the SDK you touched.

## Pull requests

1. Fork, branch from `main`, make the change.
2. Add a regression test for each behavior change.
3. Update docs when the public surface changes (`README.md`, `docs/`,
   `CHANGELOG.md` under "Unreleased").
4. Complete the [pull request template](.github/PULL_REQUEST_TEMPLATE.md).

Maintainers review for correctness, compatibility with the supported protocol
versions, and the ground rules above. See [governance](GOVERNANCE.md) for how decisions are
made.

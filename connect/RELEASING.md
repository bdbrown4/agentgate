# Review an AgentGate Connect release

The [Connect workflow](../.github/workflows/connect.yml) builds and tests the native packages. It has read-only repository access and no package publishing credentials. Each library ships a native gateway and its own Doctor implementation. The [npm package](https://www.npmjs.com/package/@bdbrown4/agentgate) contains the TypeScript implementation. The [container](Dockerfile) builds that implementation from source. Pull requests run the comparisons. Only an eligible main-branch run uploads the six native candidate files.

## Verify transaction and recovery contracts

From the installed consumer environment used by the workflow, run these commands
against disposable loopback PostgreSQL and Redis instances. Never use a production
database, provider or credential. The suite clears its test namespaces.

```sh
python connect/doc-snippets.py --packed --guide transactions
python connect/transaction-conformance.py --external
python connect/transaction-protocols.py
node connect/transaction-browser.mjs
```

For each of SQLite, PostgreSQL and Redis, expect one winner per race and all 25
ordered writer-to-recovery combinations. The [transaction guide](../docs/transactions.md)
explains what the merchant must implement. The browser fixture needs the same
site Playwright installation as the WebMCP checks.

## Check the bundled validation data

Run `node connect/schema-unicode.mjs --check` from the repository root to
verify all four copies of the Unicode tables offline. The native validators
use the aliases and code point intervals directly. The
[schema comparison](schema-conformance.py) exercises installed packages,
including property aliases, combining characters, astral code points and
invalid patterns. It compares accept/reject decisions against TypeScript.

To regenerate the data, use a Node build reporting `17.0` for
`process.versions.unicode`. Put the Unicode 17.0.0
[property aliases](https://www.unicode.org/Public/17.0.0/ucd/PropertyAliases.txt),
[property value aliases](https://www.unicode.org/Public/17.0.0/ucd/PropertyValueAliases.txt)
and [license](https://www.unicode.org/license.txt) under
`connect/artifacts/unicode/` with their original filenames. Run
`node connect/schema-unicode.mjs`. The [generator](schema-unicode.mjs)
checks each source digest and embeds the license. Review changes to
the inputs, resulting digest and all four packages together.

## Inspect the candidates

1. Find the successful [Connect run on main](https://github.com/bdbrown4/agentgate/actions/workflows/connect.yml) for the reviewed commit. Check both the Docker and native jobs. Download its `agentgate-connect-1.4.1-<commit>` artifact within 30 days.
2. Extract it to a clean directory. Compare `REVISION` with the full Git commit ID and `TOOLCHAINS.json` with the build environment. Reject local edits, an unexpected revision or a run from an untrusted branch.
3. Run `sha256sum --check SHA256SUMS` from the extracted directory. Compare the checksums of the six packages and both metadata files with the eight lines printed in the run. Keep the original files and digest list together. Archives from another build can have different timestamps or build metadata.
4. Review the package names, versions, contents, licenses and release notes. Confirm the intended registry account and project name before the first release. Record approval for each destination separately.

| Destination | What the owner reviews | Publication boundary |
| --- | --- | --- |
| [PyPI](https://docs.pypi.org/trusted-publishers/creating-a-project-through-oidc/) | `agentgate_connect-1.4.1-py3-none-any.whl` and `agentgate_connect-1.4.1.tar.gz` | Both belong to `agentgate-connect`. Install the wheel and run `agentgate-doctor-py --help`. |
| [NuGet](https://learn.microsoft.com/en-us/nuget/nuget-org/trusted-publishing) | `AgentGate.Connect.1.4.1.nupkg` and `AgentGate.Connect.Doctor.1.4.1.nupkg` | The first is the library. The second is the standalone .NET tool, built with the packaged library. Review both IDs. |
| [Go](https://go.dev/doc/modules/managing-source) | `agentgate-connect-go-v1.4.1.zip` | The ZIP is a test of the module layout. Publishing uses the Git tag `sdks/go/v1.4.1` at the approved commit. Compare the downloaded module checksum with the `h1:` value in the Go job. |
| [crates.io](https://doc.rust-lang.org/cargo/reference/publishing.html) | `agentgate-connect-1.4.1.crate` | Review `agentgate-connect` from `sdks/rust`. Work from the exact clean revision and locked dependencies. If Cargo repacks the source, compare its contents before release. |

After release, install each approved version in a clean consumer project and run its Doctor against the [local example](../docs/connect.md). Verify the expected tool names and `toolCalls: 0`. A new Go version requires a new tag. Never retarget a published version.

## Publish one reviewed build

The [manual release workflow](../.github/workflows/release-native.yml) is
separate from pull requests, CI and the npm workflow. The repository owner
runs it on `main`. Select the successful Connect run for the current commit
and copy the SHA-256 of the **manifest itself** from the verification step.
This is a 64-character hexadecimal string. The Actions artifact digest and
the six individual package hashes describe different files.

1. Compare the run's commit, the downloaded `REVISION` and `git rev-parse HEAD`.
   Verify the files and manifest on the release machine. Run
   `python connect/verify_release.py ./review COMMIT MANIFEST_SHA256`.
2. From **Actions → Publish verified Connect packages → Run workflow**, choose
   `verify`, the numeric run ID and the manifest digest. This checks the run,
   revision and payloads without registry access. Changing `main` requires
   a fresh build and review.
3. Select one destination at a time using the same ID and digest. The
   workflow repeats the checks before requesting credentials. The PyPI
   and NuGet jobs use the reviewed files directly. Cargo requires a clean
   source checkout and a byte-for-byte package comparison before publication.
4. Install from the public source and check behavior. Verify the PyPI
   digests, compare the NuGet library and tool assemblies after registry
   signing, and compare the crates.io checksum. For Go, push the reviewed
   `sdks/go/v1.4.1` tag separately and verify both module and `go.mod` sums.
   If a registry partially accepted a release, first inspect the accepted
   package. Never overwrite, move a tag or silently skip a conflicting file.

| Destination | Publisher setup |
| --- | --- |
| `pypi` | Use the PyPI GitHub publisher for `bdbrown4/agentgate`, file `release-native.yml` and environment `pypi`. For a new project, use a pending publisher named `agentgate-connect`. |
| `nuget` | Set the same repository and file with environment `nuget`. Allow the library and tool IDs. Supply the NuGet profile username to the workflow. |
| `crates-io` | For the first publish only, select the bootstrap option. Use the short-lived `CRATES_IO_TOKEN` Actions secret with `publish-new` for `agentgate-connect`. Revoke that token after use. For existing projects, configure the [crates.io publisher](https://github.com/rust-lang/crates-io-auth-action) with environment `crates-io` and leave bootstrap off. |

For TypeScript, the release-commit tag `v4.4.1` must match the npm
workspace version. The [npm workflow](../.github/workflows/publish.yml)
stages the package for owner approval. Compare its printed integrity with
the public version before checking the GitHub Packages mirror. See
[feature maturity and release policy](../docs/support.md#release-policy).

## Repeat the checks locally

Use a clean checkout at the revision you are reviewing. Follow the [Connect workflow](../.github/workflows/connect.yml) in order. It tracks patch updates within the specified Node, Python, .NET and Go versions, installs stable Rust and resolves Python build tools at build time. Compare the actual versions in `TOOLCHAINS.json` alongside `REVISION` when reproducing a candidate. Run commands from the repository root unless a step specifies a working directory.

| Input to the comparison | How to avoid an accidental source build |
| --- | --- |
| TypeScript | Pack the current build into `connect/artifacts`. Install that tarball under `connect/artifacts/installed`. Check the [SDK reference](../docs/language-reference.md) with `node connect/check-sdk-reference.mjs`. |
| Python | Use a fresh virtual environment. Build the sdist and wheel, install the wheel with the `example,test,storage` extras used by CI, then run `python -m pip check`. Point `AGENTGATE_DOCTOR_PYTHON` at the installed executable. |
| .NET | Use a fresh `NUGET_PACKAGES` directory and the local candidate feed. Remove earlier builds from `NUGET_FALLBACK_PACKAGES` for this process. Supply `-p:RepositoryCommit=$(git rev-parse HEAD)` to both pack commands. Build both bakeries, the contract runner and Doctor with `UsePackedConnect=true`. Check that the library type in `project.assets.json` is `package`. The packed guide checks compare the DLL bytes with the candidate, since two builds can share a version. Point `AGENTGATE_DOCTOR_DOTNET` at the installed tool. |
| Go | Run `python connect/package-go.py`. It builds the module ZIP, downloads it via a temporary file proxy, compares each member and builds both examples and the consumer. |
| Rust | Run `cargo package --locked` in `sdks/rust`. Run the unpacked crate's default tests first. Then use the workflow's manifest paths and `--all-features` to build Doctor and both examples, followed by the contract consumer. Reversing the order can replace Doctor with a build that lacks the storage drivers. The guide check uses `package/agentgate-connect-1.4.1` under `CARGO_TARGET_DIR`, defaulting to `sdks/rust/target`. |

In `--packed` mode the [guide check](doc-snippets.py) verifies the resolved
Node entry and compares the installed JavaScript with the tarball in
`connect/artifacts`. It checks the isolated Python interpreter against
the wheel in `sdks/python/dist`. Keep both archives in place. A workspace
link or an editable install can otherwise hide a packaging error.

The [programmatic Doctor examples](../docs/native-doctor.md) run against a
temporary loopback peer. The harness substitutes its port, checks each exit
code and verifies that the only RPCs are discovery and tool listing.

The guide check builds the examples with the normal toolchains. When it starts each native quote or OAuth server, it restricts `PATH` to that example's temporary directory and omits the host's application credentials. The example runs on a temporary loopback port. The OAuth flow uses a freshly generated local key.

For a focused check of the [language reference](../docs/language-reference.md), run `node connect/check-sdk-reference.mjs` after building TypeScript and `python connect/doc-snippets.py --packed --guide language-reference` after preparing the four native packages. The latter checks Python attributes, compiles C# references, looks up Go symbols with `go doc` and resolves Rust paths with `rustdoc`. To check one column, append `python`, `csharp`, `go` or `rust`.

Now rerun the client-facing checks. The [public gateway suite](gateway-conformance.py) sends the same requests to each HTTP process. That includes the executable examples from [Trace a live quote](../docs/native-protocols.md). The [pairing suite](gateway-matrix.py) inspects each public gateway with every Doctor. The final command covers the optional private service connection separately.

```sh
set -e
python connect/doctor-conformance.py
python connect/doctor-conformance.py typescript
python connect/doctor-matrix.py
for lang in typescript python go dotnet rust; do
  python connect/doctor-advanced.py "$lang"
  python connect/gateway-conformance.py "$lang"
  python connect/gateway-matrix.py "$lang"
done
python connect/client-interop.py
python connect/doc-snippets.py --packed
node connect/conformance.mjs --doctors --installed --gateway=all
```

For [browser checks](browser-conformance.mjs), install the site dependencies and supported browser as shown in CI. Run `python connect/browser-conformance.py`. Playwright opens isolated local pages and supplies test WebMCP providers. On Windows, run `python connect/doctor-windows.py` as well. That test checks literal command arguments, child environment filtering and the Windows npm launcher conventions with a local fixture.

After the browser setup, run `python connect/contract-conformance.py`. This
uses the five installed test APIs, a loopback gateway and a Chromium page.
Check [the expected failures](contract-conformance.py) as well as successful
quotes. Verify a missing browser, a changed snapshot or a wrong response ID
stops before the next adapter runs.

## Investigate a mismatch

| Symptom | Check first |
| --- | --- |
| Two clients list different tools | Compare credential, protocol revision and request path. Read the anonymous and scoped cases in the [access tests](gateway-conformance.py). A private tool must remain hidden from anonymous clients. |
| A Doctor report disagrees with the TypeScript result | Run `python connect/doctor-matrix.py --output connect/artifacts/reports` with the same binaries. Compare the named scenario in each JSON file. The comparison excludes environment-specific evidence such as changing ports. |
| An installed guide fails while a source build passes | Check the package members, the selected module path, the NuGet cache and the exact crate manifest. Resolve a stale artifact before changing the example. |
| A callback runs twice or a consent decision disappears | Reproduce on disposable stores. Save the backend, worker language pair, operation phase and result. Keep credentials, tokens, arguments and addresses out of reports. |

The client checks are a subset of the release workflow. Run the other workflow checks before approving an artifact, including cancellation, policy, schema, identity, OAuth, federation, command-line tools and simulated payments. The suites that take `--external` require disposable databases configured through `AGENTGATE_TEST_POSTGRES_URL` and `AGENTGATE_TEST_REDIS_URL`. These exercises write test state and run multiple workers against it. Use dedicated local instances with no customer records. The [migration notes](../docs/migration.md) explain which shared workers to upgrade together.

## Assemble a review copy

The collector accepts a new empty output directory. Use `--nuget PATH` for a separate NuGet feed or `CARGO_TARGET_DIR` for a custom Rust package directory. A local collection only verifies that build. The approved release files must match the reviewed revision and its manifest.

```sh
python connect/collect.py connect/artifacts/review
(cd connect/artifacts/review && sha256sum --check SHA256SUMS)
```

The [npm workflow](../.github/workflows/publish.yml) stages the TypeScript package for a separate npm approval. Neither staging nor approving that package publishes any of the native SDKs.

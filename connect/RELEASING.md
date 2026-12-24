# Review an AgentGate Connect release

The [Connect workflow](../.github/workflows/connect.yml) builds and tests the native packages. It has read-only repository access and no package publishing credentials. The gateway ships in the existing [npm package](https://www.npmjs.com/package/@bdbrown4/agentgate). The container is a [source build](Dockerfile).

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

1. Find the successful [Connect run on main](https://github.com/bdbrown4/agentgate/actions/workflows/connect.yml) for the reviewed commit. Check both the Docker and native jobs. Download its `agentgate-connect-0.1.0-<commit>` artifact within 30 days.
2. Extract it to a clean directory. Read `REVISION` and compare it with the full Git commit ID. Reject any local edits, an unexpected revision, or a run from an untrusted branch.
3. Run `sha256sum --check SHA256SUMS` from the extracted directory. Compare the checksums with the six lines printed in the run. Keep the original files and digest list together. Archives from another build can have different timestamps or build metadata.
4. Review the package names, versions, contents, licenses and release notes. Confirm the intended registry account and project name before the first release. Record approval for each destination separately.

| Destination | What the owner reviews | Publication boundary |
| --- | --- | --- |
| [PyPI](https://docs.pypi.org/trusted-publishers/creating-a-project-through-oidc/) | `agentgate_connect-0.1.0-py3-none-any.whl` and `agentgate_connect-0.1.0.tar.gz` | Both belong to `agentgate-connect`. Install the wheel and run `agentgate-doctor-py --help`. |
| [NuGet](https://learn.microsoft.com/en-us/nuget/nuget-org/trusted-publishing) | `AgentGate.Connect.0.1.0.nupkg` and `AgentGate.Connect.Doctor.0.1.0.nupkg` | The first is the library. The second is the standalone .NET tool, built with the packaged library. Review both IDs. |
| [Go](https://go.dev/doc/modules/managing-source) | `agentgate-connect-go-v0.1.0.zip` | The ZIP is a test of the module layout. Publishing uses the Git tag `sdks/go/v0.1.0` at the approved commit. Compare the downloaded module checksum with the `h1:` value in the Go job. |
| [crates.io](https://doc.rust-lang.org/cargo/reference/publishing.html) | `agentgate-connect-0.1.0.crate` | Review `agentgate-connect` from `sdks/rust`. Work from the exact clean revision and locked dependencies. If Cargo repacks the source, compare its contents before release. |

After release, install each approved version in a clean consumer project and run its Doctor against the [local example](../docs/connect.md). Verify the expected tool names and `toolCalls: 0`. Update any preview availability statements only after those registry installs succeed. A new Go version requires a new tag. Never retarget a published version.

## Repeat the checks locally

The workflow contains the exact build commands and toolchain versions. Run those steps from the repository root with all four runtimes available. After installing the native candidates and the npm tarball into `connect/artifacts/installed`, use the following checks.

```sh
python connect/doctor-conformance.py
python connect/doctor-conformance.py typescript
node connect/conformance.mjs --doctors --installed
python connect/collect.py connect/artifacts/review
(cd connect/artifacts/review && sha256sum --check SHA256SUMS)
```

The first command checks the four native Doctors with Node off the executable path. The second invokes the installed npm CLI by absolute path against the same peers. The third checks each native Doctor as an anonymous user and a scoped reader against the same gateway connected to five different private services. Both protocol revisions must enforce the basket schema, quantity bounds and access rules. The collector expects a new empty output directory. Use `--nuget PATH` for a separate NuGet feed or `CARGO_TARGET_DIR` for a custom Rust build directory.

The [npm workflow](../.github/workflows/publish.yml) stages the gateway for a separate npm approval. Neither staging nor approving that package publishes any of the native SDKs.

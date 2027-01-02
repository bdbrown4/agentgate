# AgentGate Doctor for .NET

Check which tools an agent can discover and connect to on a website or a local MCP server. Doctor reports the selected endpoint, protocol handshake and visible tools. The default inspection makes **zero business tool calls**.

This .NET tool includes the C# Doctor engine and the AgentGate Connect library. Use the .NET 10 SDK and ASP.NET Core runtime. No Node.js installation or AgentGate gateway is required for inspection.

Use `Doctor.AssessSearchQuality` or `agentgate-doctor-dotnet --search-quality menu.json --json` to [check search quality](https://bdbrown4.github.io/agentgate/docs/search-quality/). Score recorded results offline, including missing IDs, unexpected matches, duplicate hits and first-match rank. Only reviewed local stdio cases can execute a search tool.

## Install the command

Install [AgentGate.Connect.Doctor from NuGet](https://www.nuget.org/packages/AgentGate.Connect.Doctor/1.4.1) in a project with a local tool manifest. Create one with `dotnet new tool-manifest` first if necessary.

```sh
dotnet tool install --local AgentGate.Connect.Doctor --version 1.4.1
dotnet tool run agentgate-doctor-dotnet -- --version
dotnet tool run agentgate-doctor-dotnet -- --help
```

To inspect the matching source without installing a package, run `dotnet run --project sdks/dotnet/DoctorCli -- --help` from the [repository](https://github.com/bdbrown4/agentgate).

## Inspect a website

Replace the example address and expected tool with a site you operate.

```sh
dotnet tool run agentgate-doctor-dotnet -- doctor https://shop.example --front-door --domain-root --expect-tools quote_cart --json
```

The report separates machine-readable discovery, text-only discovery and connection readiness. Check `tools.listed` and `toolCalls` for the names visible to this caller and the number of tool invocations. A successful listing establishes what a client could connect to. Each client decides which tools to use.

For a working local example, start the [ASP.NET Core bakery](https://github.com/bdbrown4/agentgate/tree/main/sdks/dotnet#try-the-complete-shop) and use `http://127.0.0.1:8000` as the target. To inspect a restricted service, pass a variable name with `--bearer-env NAME`. Keep the token itself out of the URL, command line and logs.

## Inspect a local MCP process

```sh
dotnet tool run agentgate-doctor-dotnet -- --stdio --json -- ./my-mcp-server
```

Use a trusted executable. Doctor launches it directly, so the process can perform its own startup actions. Explicit local functional checks require a reviewed `--cases` file and an `--allow-tools` list. See [native Doctor](https://bdbrown4.github.io/agentgate/docs/native-doctor/) for request limits and report examples.

## Use the result in CI

| Exit code | Meaning |
| --- | --- |
| `0` | Completed with no failed checks. Review any warnings. |
| `1` | At least one check failed. |
| `2` | Invalid invocation or incomplete inspection. |

Use `baseline capture` and `baseline compare` to detect changes in a caller's visible tools. Keep the reports private. For local starter projects, validation and offline registry export, see the [CLI guide](https://bdbrown4.github.io/agentgate/docs/native-cli/).

For an in-process C# API or an ASP.NET Core gateway, use [AgentGate.Connect](https://bdbrown4.github.io/agentgate/docs/native-dotnet/).

AgentGate is [MIT licensed](https://github.com/bdbrown4/agentgate/blob/main/LICENSE). The package includes `LICENSE`, `THIRD-PARTY-NOTICES.txt` and the `notices/` directory.

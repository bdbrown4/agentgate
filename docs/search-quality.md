# Search quality

A shop listed 17 products for “sourdough” and zero for “sourdough bread.” Its MCP server was reachable and described the right search tool. A customer could still miss every loaf.

**Search quality** checks which records came back. Supply the IDs you expect for each query, including cases where the right result is an empty list. TypeScript 4.4.0 and AgentGate Connect 1.4.0 support the same plans, findings and exit codes in five independent Doctor engines.

| You have | Run | Side effects |
| --- | --- | --- |
| Ranked IDs from a site, database, MCP, WebMCP or A2A test | `doctor --search-quality menu.json` | Reads one file offline. No tool calls. |
| A trusted local MCP search tool | `doctor --stdio --cases stdio.json --allow-tools find -- …` | Starts the executable and calls the listed tool. Review the code and arguments first. |
| A website URL | [Website Doctor](doctor.md) | Inspects discovery and MCP metadata. It does not run searches. |

## Reproduce a miss in one minute

Save this as `menu.json`. The first query should return two loaves. The second should have no matches.

```json
{
  "cases": [
    {
      "query": "sourdough bread",
      "expectedIds": ["original", "sandwich"],
      "resultIds": []
    },
    {
      "query": "sourdough starter",
      "expectedIds": [],
      "resultIds": []
    }
  ]
}
```

Pick the command for your [installed SDK](native-doctor.md). The native CLIs also accept the command without the `doctor` prefix.

```sh
npx @bdbrown4/agentgate@4.4.0 doctor --search-quality menu.json
agentgate-doctor-py doctor --search-quality menu.json
agentgate-doctor-dotnet doctor --search-quality menu.json
agentgate-doctor-go doctor --search-quality menu.json
agentgate-doctor-rs doctor --search-quality menu.json
```

Each command exits with code 1 and prints the same outcome.

```text
Search quality  1 passed, 1 failed, 2/2 scored
Positive cases  1  Negative controls  1
Case 1  empty
```

Change the first `resultIds` to `["original", "sandwich"]` and run it again. Both cases pass. For an example with pack sizes and a ranking requirement, download the [passing menu fixture](../examples/search-quality/menu.json).

For a larger example, [replay Rustbelt’s 70 searches](rustbelt-bakehouse.md#replay-both-results-offline) before and after a change to the bakery’s matcher. Both files use the same expected products.

## Build a useful test set

1. Pick a fixed catalog, caller, locale, filters and result window. Take the IDs in the order a shopper sees them. Decide whether you are testing just the first page or the complete result set.
2. Write expected IDs from the catalog and the business rules before looking at the search results. Include an exact product name, a familiar synonym, a variant with the words reordered and a phrase that should find multiple sizes.
3. Include controls for absent products, unavailable sizes and unsupported claims. A query such as “gluten free bread” should stay empty unless the catalog supports that claim. This test cannot establish food safety.
4. Capture the results of the actual application search in a fixture. Treat errors, timeouts and absent fields as failures. Only record `[]` for a successful response containing zero items.
5. Run the same cases after the change. Review each new match. If a search returns every record it will fail the strict checks and negative controls.

A hand-picked suite measures those cases. To estimate the customer impact, use a representative sample with appropriate consent and remove personal details before storing it. Doctor does not send these checks to a reporting service.

### Offline file format

The root object has one field, `cases`, containing 1–500 objects. The CLI reads a regular UTF-8 JSON file of at most 1 MiB. Use a local file without a symlink. Put `--search-quality` first and `--json` last. Website options, URLs and stdin cannot be combined with this mode.

| Field | Meaning |
| --- | --- |
| `query` | Required description of the search, up to 512 UTF-8 bytes. Used to identify the case in your file. Doctor never executes this string in offline mode. |
| `expectedIds` | Required array of unique, case-sensitive strings. Every expected ID must be present. An empty array requires zero results. |
| `resultIds` | Required array of actual IDs in ranked order. Keep duplicates so Doctor can flag them. |
| `allowExtra` | Optional boolean. Defaults to `false` for an exact set. Use `true` only for a positive case where other results are acceptable. |
| `maxFirstRank` | Optional integer from 1 to 1000 for positive cases. At least one expected result must appear within this one-based position. This never relaxes the required set. |

Each array allows up to 1,000 IDs, each 1–256 UTF-8 bytes. Use strings even for numeric identifiers. IDs and queries cannot be empty or contain ASCII control characters, replacement characters or leading/trailing ASCII spaces. Duplicate JSON object keys and unrecognized fields are invalid. Use synthetic IDs where possible. The file itself can contain sensitive values.

## Exercise a real local search

Review the [in-memory example server](../examples/search-quality/stdio.py) and [three-case plan](../examples/search-quality/stdio.json) before running them from a repository checkout. This fixture uses Python's standard library. It holds a small example menu in memory and never contacts the bakery.

```sh
npx @bdbrown4/agentgate doctor --stdio --cases examples/search-quality/stdio.json --allow-tools find --json -- python examples/search-quality/stdio.py
```

You can replace `npx @bdbrown4/agentgate doctor` with any native Doctor command above. The fixture returns three matching cases. For your own server, replace the command after `--` and use its exact tool name and arguments.

```json
{
  "cases": [
    {
      "tool": "find",
      "arguments": {"query": "sourdough bread"},
      "expect": {
        "search": {
          "itemsPath": ["page", "items"],
          "idField": "sku",
          "expectedIds": ["original", "sandwich"],
          "maxFirstRank": 1
        }
      }
    }
  ]
}
```

Doctor reads `structuredContent.page.items` and extracts `sku` from each object. For `{"products":[{"id":"original"}]}` use `"itemsPath":["products"]` and `"idField":"id"`. An empty path selects a top-level array when the negotiated protocol permits one. Paths contain up to eight literal field names. Each field starts with an ASCII letter or underscore followed by letters, digits, underscores or hyphens, up to 64 characters. The names `__proto__`, `prototype` and `constructor` are reserved. There is no expression evaluator, text fallback or automatic pagination.

**Only use disposable, trusted local services.** A search tool can write logs, contact other services or change state. Starting a program runs its code with your permissions. The [local Doctor limits](doctor.md#run-functional-cases-over-stdio) apply, including 1–20 cases, 64 KiB and an exact allowlist. The local case file contains real arguments. The child sees them.

- Keep every expectation in the file in `search` mode. Use a separate file for text or whole-object comparisons.
- Doctor validates the file before launch and checks every name, input schema and argument before the first business call. All selected tools must explicitly advertise `readOnlyHint: true` and must not advertise `destructiveHint: true`. The allowlist and operator review are still essential.
- A valid result with poor relevance produces a failing check and the next reviewed search runs. A tool error, bad envelope, missing array, malformed ID or interruption stops the batch. An unreadable response cannot pass a negative control. Doctor never retries a tool call automatically.

## Read the report in CI

Append `--json` to the offline command or put it before `--` in local mode. Read `assessments.searchQuality`. The report gives one-based case numbers, counts and issue names. Match the numbers back to your private input. Query text, arguments, returned documents and product IDs stay out of the search report. A local MCP report still includes the server's tool names and metadata.

| Issue | Meaning | First thing to check |
| --- | --- | --- |
| `empty` | A positive case returned zero results. | Are words required to be adjacent? |
| `missing` | A nonempty result omitted at least one required ID. | Check pack sizes, plural forms and pagination. |
| `unexpected` | A strict positive case returned extra IDs. | Look for overly broad synonym or category rules. |
| `negativeHit` | A negative control matched something. | Verify that quantities and restrictive terms were preserved. |
| `duplicate` | One or more IDs appeared repeatedly. | Check joins, merged result sets and cursors. |
| `rank` | The first relevant result came too late. | Give direct matches precedence over expansions. |

`planned` counts the reviewed cases. `scored` counts valid result sets. `passed` plus `failed` equals `scored`. `positiveCases` and `negativeCases` also refer to scored cases. `counts` counts cases per issue. One row can have several issues. `cases` includes `index`, `expected`, `returned`, `matched`, `unexpected`, `duplicates`, `firstRank` and `issues`. Match and unexpected counts use distinct IDs. `firstRank` is zero when no expected ID was found. `allowExtra` suppresses the unexpected finding while preserving its count. A missing relevant ID raises `empty` or `missing`, with `rank` reserved for a relevant hit that appeared too late.

Fail the build on any nonzero exit. Code 0 means all checks passed, code 1 indicates a failed check, and code 2 indicates invalid input or an incomplete run. For local cases, examine `toolCalls` and `checks` if `scored` is lower than `planned`. The counter can include a call that never produced a score.

## Call the scorer in your own tests

The library functions return the search-quality object directly. None starts a process or sends a request. Decode JSON into a plain object for TypeScript or Python. Pass UTF-8 bytes for the other three libraries.

| SDK | Import | Call |
| --- | --- | --- |
| TypeScript | `@bdbrown4/agentgate/testing` | `assessSearchQuality(plan)` |
| Python | `from agentgate_connect.doctor import assess_search_quality` | `assess_search_quality(plan)` |
| .NET | `using AgentGate.Connect;` | `Doctor.AssessSearchQuality(bytes)` |
| Go | `github.com/bdbrown4/agentgate/sdks/go/doctor` | `quality, err := doctor.AssessSearchQuality(data)` |
| Rust | `agentgate_connect::doctor` | `doctor::assess_search_quality(&data)?` |

Run one of the following in an application with your [SDK installed](https://bdbrown4.github.io/agentgate/docs/languages/#install-a-release). Save the [three-case menu](../examples/search-quality/menu.json) as `menu.json` in your working directory. It contains a ranked match, a query with extra results allowed and a negative control. Each example checks that all three passed. To see a failure, empty the first `resultIds` array and leave its `expectedIds` alone.

### TypeScript

This example also runs as an ES module with Node.js. The testing helpers have their own package entry point.

```js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assessSearchQuality } from '@bdbrown4/agentgate/testing';

const plan = JSON.parse(readFileSync('menu.json', 'utf8'));
const report = assessSearchQuality(plan);
assert.equal(report.passed, 3);
assert.equal(report.failed, 0);
```

### Python

```python
import json
from pathlib import Path

from agentgate_connect.doctor import assess_search_quality

plan = json.loads(Path("menu.json").read_text(encoding="utf-8"))
report = assess_search_quality(plan)
assert report["passed"] == 3
assert report["failed"] == 0
```

### .NET

```csharp
using AgentGate.Connect;

var data = File.ReadAllBytes("menu.json");
var report = Doctor.AssessSearchQuality(data);
if (report["passed"]?.GetValue<int>() != 3 || report["failed"]?.GetValue<int>() != 0)
{
    throw new InvalidOperationException("Check the menu search results.");
}
```

### Go

```go
package main

import (
	"log"
	"os"

	"github.com/bdbrown4/agentgate/sdks/go/doctor"
)

func main() {
	data, err := os.ReadFile("menu.json")
	if err != nil {
		log.Fatal(err)
	}
	report, err := doctor.AssessSearchQuality(data)
	if err != nil {
		log.Fatal(err)
	}
	if report.Passed != 3 || report.Failed != 0 {
		log.Fatal("check the menu search results")
	}
}
```

### Rust

```rust
use agentgate_connect::doctor;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let data = std::fs::read("menu.json")?;
    let report = doctor::assess_search_quality(&data)?;
    assert_eq!(report["passed"], 3);
    assert_eq!(report["failed"], 0);
    Ok(())
}
```

### Take it into your test suite

Keep the expected set independent. Replace each `resultIds` array with ranked IDs from the implementation you ship. Use [cross-protocol contracts](contract-testing.md) to check whether read-only operations also leave stock and payment state unchanged. A passing relevance check alone cannot establish that.

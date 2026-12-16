# Whole-corpus agent with SubQ Savant

This demo sends a question and all selected documents to [SubQ Savant](https://subq.ai)
in one request. The answer can cite information across files. A second example
asks the model to propose a reservation change, then checks the proposal against
the source records before requesting approval.

Run the commands below from the **AgentGate repository root** after `npm ci`.
The offline replay uses the synthetic data already in the repository. Live
requests require `SUBQ_API_KEY` in your environment and may incur provider charges.

## Replay a recorded reservation change offline

```sh
npm run contextmax:replay
```

The [reconciliation example](reconcile/README.md) follows a customer who wants
to move a kayak reservation. The answer depends on availability tables, a
superseding maintenance memo, prices, a stale customer quote and a credit
policy spread over 41 synthetic documents. An inbox digest also contains
instructions that the workflow must treat as untrusted data.

Replay verifies saved answers and citations from the latest recorded run.
It requires no API key or network connection. See the
[recorded runs](reconcile/runs/) and [demo scenes](reconcile/demo/).

## Reproduce the comparison

The live `contextmax:reconcile` run checks the file list and digests against a
manifest and verifies dates, prices, credit eligibility and citations. It
simulates both approval and rejection, records receipts and checks that a
declined attempt leaves the reservation unchanged.

```sh
npm run contextmax:corpus
npm run contextmax:reconcile
npm run contextmax:replay
```

The first command regenerates the fictional outfitter's documents, manifest
and held-out answer key. The live run makes two model requests using the same
model and output contract. One receives the entire corpus, the other receives
a BM25 selection with a 6,000-token retrieval budget. The answer key stays
local. The final command replays the recorded result.

The [recorded comparison](reconcile/README.md#recorded-result-run-2026-12-12t20-29-22-790z)
shows both approaches verified all eight facts on this task. The limited
selection included the needed documents in that run. Results depend on the
scenario and on which documents the retrieval step selects.

The run records include the model, API route, file count, corpus digest,
request counts, elapsed time, verification summary and outcome. Use
`usage.prompt_tokens` and `usage.completion_tokens` for provider-reported token
counts. The character-based corpus estimate measures only the documents.
Elapsed time is measured locally.

## Ask questions about your own files

**Choose public or synthetic material.** The demo sends the selected document
contents, system prompt and question to the configured provider. The default
endpoint is `https://api.subq.ai/v1/chat/completions`. Set `CORPUS_ROOTS`
explicitly before running a live query. It defaults to the current directory.

These examples use a POSIX shell with `SUBQ_API_KEY` already set. Choose one
command for a single question or a local HTTP server.

```sh
CORPUS_ROOTS="docs|.md" npm run contextmax:ask -- "Which pages describe pickup dates?"
CORPUS_ROOTS="docs|.md" npm run contextmax
```

`CORPUS_ROOTS` accepts a comma-separated list of folders or files. A
pipe selects extensions for one entry, as in `docs|.md;.mdx`. The
[CLI](cli.ts) reports prompt-token usage for each question.
[The model client](savant.ts) reads `SUBQ_API_KEY` from the environment.
Keep the key out of source files and generated artifacts.

The [server](server.ts) defaults to port 8792. Its [gateway](gateway.ts)
exposes the same corpus through several interfaces.

| Interface | What it provides |
|---|---|
| `POST /mcp` | `ask_corpus` and `corpus_stats` |
| `POST /a2a` | Questions and answers through an A2A agent |
| `corpus://manifest` | An MCP resource listing documents and sizes |
| `/llms.txt` and `/.well-known/ai-catalog.json` | Discovery documents |
| Agent and MCP server cards | Connection details and available skills |
| `/webmcp.js` | Tool registration for compatible browsers |

For a separate storefront with a chat console, see the
[Mentor Kitchen Supply showcase](../showcase/README.md). Its instructions
cover the browser demo, streaming responses, server configuration and the
optional chat sidecar. The [synthetic payments demo](../payments.ts) runs
from the repository root with `node --experimental-strip-types demo/payments.ts`.

## Project history and credits

The owner entered AgentGate in SubQ's ContextMax competition. Francis, an agent
running in Hermes, used `subq-savant-1.4` through the SubQ API for the 2.0.0
design, implementation, tests, documentation, demo and long-context workflow
in one continuous job. Savant also assisted with the earlier 1.0.0 work.
The project owner supplied the 2.0.0 brief and made release decisions.

The project credits the MCP and A2A TypeScript SDKs, Express and Next.js for
adapters and examples, and Redis and PostgreSQL clients for state adapters and
tests. The core package has zero runtime dependencies.

[Back to the AgentGate README](../../README.md)

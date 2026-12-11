# Whole-corpus agent (Contextmaxxing demo)

An agent gateway that answers from an **entire corpus in one context
window** - every document in every request, no chunking, no embeddings, no
retrieval.

```text
question ──► agentgate MCP / A2A ──► full corpus + question ──► SubQ Savant ──► answer
                                          (one request)
```

The contrast with RAG is the point: a retrieval pipeline decides what the
model may see *before* it sees anything, so cross-document questions ("where
do these docs contradict each other?") only work if the retriever happened
to fetch both halves. Here the model holds all of it at once and cites the
documents it used.

## Run it

```bash
# ask from the CLI - one Savant request per question
CORPUS_ROOTS="/path/to/blog/content,/path/to/portfolio/src" \
SUBQ_API_KEY=... npm run contextmax:ask -- "What have I written about agents?"

# or serve it as a full agent gateway (llms.txt, AI Catalog, /mcp, /a2a, /webmcp.js)
CORPUS_ROOTS="..." SUBQ_API_KEY=... npm run contextmax
```

`CORPUS_ROOTS` is a comma-separated list of folders or files. Each entry can
pin extensions with a pipe: `docs|.md;.mdx`. The default corpus is the
current directory.

## Surfaces

- `POST /mcp` - `ask_corpus` (whole-corpus answer), `corpus_stats`
- `POST /a2a` - the same Q&A as an A2A agent
- `corpus://manifest` - every document with its size
- `/llms.txt`, `/.well-known/ai-catalog.json`, agent card, MCP server card, `/webmcp.js`

## What it proves

- ~123k characters (35,466 real prompt tokens) of blog posts, site source
  and docs answered in a single request, with per-document citations.
- The answer quality depends on *everything* being present: the model
  reconciles documents that never co-occur in a search result. A real run
  over 29 documents (35,334 prompt tokens) asked "where do these documents
  contradict each other?" and found that the blog says WebMCP registers
  tools on `navigator.modelContext` while the agentgate README says
  `document.modelContext` - a discrepancy no single-document lookup would
  surface, because the two halves live in different files.
- Token accounting is honest - `usage.prompt_tokens` from the API, not an
  estimate.

## Contest entry draft

**Category:** Best Agent Workflow

**X post:**

> Agents don't need another search box - they need the whole building.
> Built a zero-RAG agent gateway with @subquadratic Savant: every question
> carries an ENTIRE site/repo (123k chars, 35k tokens) in one request, and
> the model cites documents across the corpus. The gateway speaks
> llms.txt, AI Catalog, MCP, A2A and WebMCP - the front door agents look
> for - and Savant holds the house behind it.
> Repo: github.com/bdbrown4/agentgate
> #BuiltWithSavant #contest

**README note:** Savant powers `demo/contextmax` - the whole-corpus answer
path (`savant.ts` sends the complete corpus in one `chat/completions`
request; `gateway.ts` exposes it over MCP and A2A; `cli.ts` prints the
real prompt-token count per question).

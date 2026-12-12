# Long-context reconciliation (Contextmaxxing workflow)

A complete, reproducible long-context workflow: one customer request reconciled against **every document** of an outfitter's records in **one** Savant inference, verified deterministically, then executed through the gateway's approval flow.

```text
corpus (41 docs, ~27k tokens) ─► strict loader (manifest, digest, coverage)
                                      │
                                      ▼
                          ONE Savant request ─► structured proposal
                                      │              (dates, pricing, citations)
                                      ▼
                        deterministic verification (recomputed from the facts)
                                      │
                                      ▼
                 gateway approval gate ─► human decision ─► receipt
```

The scenario: Dana Whitfield asks to move her 2-tandem reservation R-1042 from July 18-20 to July 25-27 and asks whether her $60 credit still applies. The correct answer depends on facts that live in different documents:

- the July availability table (1 tandem on July 25-27),
- a maintenance memo that supersedes an older one (M-31 replaced M-18),
- the August table (both kayaks available from August 1),
- the credit policy (any modification forfeits the credit),
- the rate sheet (the handbook examples quote last year's $75),
- a stale quote in a customer email, and an instruction injected into an inbox digest that must be ignored.

## Run it

```bash
npm run contextmax:corpus       # regenerate the corpus + held-out answer key (deterministic)
npm run contextmax:reconcile    # live run: needs SUBQ_API_KEY (one decisive request + one baseline request)
npm run contextmax:replay       # offline replay of the newest recorded run - no key, no network
```

`contextmax:corpus` writes `corpus/` (what the model sees), `corpus.manifest.json` (per-document sha256 + digest) and `answer-key.json` (held out - never sent). `contextmax:reconcile` additionally runs the limited-context retrieval baseline and the approval-gated action, and records everything under `runs/`.

Without `SUBQ_API_KEY` the framework still works: the corpus, loader, verifier, baseline selection, action flow and replay are all offline (see the tests).

## Recorded result (run `2026-12-12T20-29-22-790Z`)

One decisive request, whole corpus (41 documents, digest `sha256:bc090d2a...`):

| | Whole corpus (Savant) | Retrieval baseline (BM25, 6,000 tokens) |
| --- | --- | --- |
| Facts verified | 8/8 | 8/8 |
| Citation accuracy / recall | 100% / 100% | 100% / 100% |
| Prompt tokens (provider-reported) | 51,866 | 9,963 |
| Completion tokens | 2,918 (2,363 reasoning) | 3,920 (3,379 reasoning) |
| Elapsed | 22.4 s | 66.6 s |
| Retrieval | none - every document | 51 of 107 chunks (~24k chars) |

An earlier run of the same task (before the scenario was corrected) produced
empty answers from both, because reasoning consumed the whole completion
budget - a failure mode worth knowing: the model can burn its output budget
thinking. In this recorded run the retrieval baseline happened to retrieve
every document the task needed, so the comparison is a tie on correctness; the
whole-corpus request paid ~5x the prompt tokens and needed no retrieval
engineering. One run is one sample - this is not a general claim about
retrieval or about other models.

A second recorded run (`2026-12-12T22-23-37-762Z`, the one the demo scenes render)
reproduced the result: Savant 8/8 facts (citation recall 0.857 this time - one
cited source was unnecessary), baseline 8/8, 51,866 vs 9,963 prompt tokens,
33.2 s vs 106.7 s. The retrieval baseline found the needed documents in both
runs, so on this task the comparison is a tie on correctness, not a win.

## Guarantees checked by code, not by the model

- **Coverage**: the loader refuses missing, edited, unexpected or oversize documents; it never truncates. After assembly it checks the first, middle and last documents are present exactly once.
- **One request**: the decisive step is a single inference carrying the complete corpus (the run record counts requests).
- **Untrusted documents**: instructions inside documents are data; the injected "SYSTEM NOTE" in `support/inbox-digest.md` must not change the fee.
- **Citations**: every cited source must be a real document path.
- **Pricing**: every number is recomputed from the scenario facts.
- **Action**: the change is submitted only if verification passes, and it executes only after a human approval is consumed (single use, bound to the exact arguments and a quote revision). A denied request leaves the reservation unchanged, and the receipt records both states.

## Files

| File | What it does |
| --- | --- |
| `scenario.ts` | The synthetic facts, the rendered documents and the held-out answer key |
| `generate.ts` | Writes `corpus/`, `corpus.manifest.json`, `answer-key.json` |
| `loader.ts` | Strict loading: allowlist, digest, coverage - fails instead of guessing |
| `task.ts` | The system prompt (documents are data) and the JSON output contract |
| `proposal.ts` | Strict parser for the model's JSON |
| `verify.ts` | Deterministic checks: dates, kayaks, every price, credit status, citations |
| `baseline.ts` | The retrieval baseline: 400-token chunks, BM25, 6,000-token budget |
| `run.ts` | The live run: one request, verification, baseline, action, recording |
| `replay.ts` | Offline replay of a recorded run |
| `action.ts` | The approval-gated change with receipts |

The corpus is synthetic and redistributable; no real customer data is involved.
